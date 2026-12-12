import { TitleType } from "name-to-imdb";
import { promises as fs } from "fs";
import path from "path";
import { Season, Sorting, createSortedSeasonList, monthToSeason, query } from "./query";
import { Anilist, IdResolver, IdSource, Imdb } from "./request";

export type Meta = {
    id: string;
    type: TitleType;
    name: string;
    poster: string;
    background?: string;
    logo?: string;
    description?: string;
    genres?: string[];
    releaseInfo?: string;
    runtime?: string;
    imdbRating?: string;
    cast?: string[];
    videos?: any[];
    behaviorHints?: {
        defaultVideoId: string;
    }
}

export class Catalog {
    private metas: Meta[] = [];
    constructor(private pathFile: string) {}
        
    addMeta(meta: Meta) {
        this.metas.push(meta);
    }

    getMetas() : Meta[] {
        return this.metas;
    }

    async writeToFile() {
        await fs.writeFile(this.pathFile, JSON.stringify({metas: this.metas.filter((m) => m?.id?.startsWith("tt") || m?.id?.startsWith("kitsu"))}, null, 2));
    }

    cleanDescription(description?: string): string {
        if (!description) return "";
        return description
            .replace(/<br\s*\/?>/gi, " ")
            .replace(/<[^>]*>/g, "")
            .replace(/\s+/g, " ")
            .trim();
    }

    async fetchCinemeta(type: TitleType, imdbId: string): Promise<any | null> {
        try {
            const stremioType = type === "movie" ? "movie" : "series";
            const res = await (globalThis as any).fetch(`https://v3-cinemeta.strem.io/meta/${stremioType}/${imdbId}.json`);
            if (!res.ok) return null;
            const json = await res.json();
            return json?.meta ?? null;
        } catch {
            return null;
        }
    }

    async fetchKitsuEpisodeThumbs(anilistId: number): Promise> {
        const thumbs = new Map<number, string>();
        try {
            const mapRes = await (globalThis as any).fetch(
                `https://kitsu.io/api/edge/mappings?filter[externalSite]=anilist/anime&filter[externalId]=${anilistId}&include=item`
            );
            if (!mapRes.ok) return thumbs;
            const mapJson = await mapRes.json();
            const kitsuId = mapJson?.included?.[0]?.id;
            if (!kitsuId) return thumbs;

            const epRes = await (globalThis as any).fetch(
                `https://kitsu.io/api/edge/anime/${kitsuId}/episodes?page[limit]=20&sort=number`
            );
            if (!epRes.ok) return thumbs;
            const epJson = await epRes.json();
            for (const ep of epJson?.data ?? []) {
                const num = ep?.attributes?.number;
                const img = ep?.attributes?.thumbnail?.original ?? ep?.attributes?.thumbnail?.large;
                if (typeof num === "number" && img) {
                    thumbs.set(num, img);
                }
            }
        } catch {}
        return thumbs;
    }

    async fetchJikanEpisodeThumbs(title: string): Promise> {
        const thumbs = new Map<number, string>();
        try {
            const searchRes = await (globalThis as any).fetch(
                `https://api.jikan.moe/v4/anime?q=${encodeURIComponent(title)}&limit=1`
            );
            if (!searchRes.ok) return thumbs;
            const searchJson = await searchRes.json();
            const malId = searchJson?.data?.[0]?.mal_id;
            if (!malId) return thumbs;

            const vidRes = await (globalThis as any).fetch(
                `https://api.jikan.moe/v4/anime/${malId}/videos/episodes`
            );
            if (!vidRes.ok) return thumbs;
            const vidJson = await vidRes.json();
            for (const ep of vidJson?.data ?? []) {
                const num = ep?.mal_id;
                const img = ep?.images?.jpg?.image_url;
                if (typeof num === "number" && img) {
                    thumbs.set(num, img);
                }
            }
        } catch {}
        return thumbs;
    }

    detectSeasonNumber(title: string): number | null {
        const match = title.match(/(?:season|s)\s*(\d+)|(\d+)(?:nd|rd|th)\s*season/i);
        if (match) {
            return Number(match[1] ?? match[2]);
        }
        return null;
    }

    async enrichVideos(videos: any[] | undefined, anilistId: number, title: string, fallbackBg: string): Promise<any[] | undefined> {
        if (!Array.isArray(videos) || videos.length === 0) return videos;

        const missingRegular = videos.filter((v) => v.season > 0 && !v.thumbnail);
        if (missingRegular.length === 0) return videos;

        let externalThumbs = await this.fetchKitsuEpisodeThumbs(anilistId);
        if (externalThumbs.size === 0) {
            externalThumbs = await this.fetchJikanEpisodeThumbs(title);
        }

        const missingSeasons = Array.from(new Set(missingRegular.map((v) => v.season))).sort((a, b) => a - b);
        const targetSeason = this.detectSeasonNumber(title) ?? missingSeasons[missingSeasons.length - 1];

        return videos.map((v) => {
            if (v.thumbnail) return v;
            const epNum = Number(v.episode ?? v.number);
            const matchedThumb = v.season === targetSeason ? externalThumbs.get(epNum) : undefined;
            return {
                ...v,
                thumbnail: matchedThumb ?? fallbackBg,
            };
        });
    }

    async saveMetaFile(meta: Meta) {
        if (!meta?.id || (!meta.id.startsWith("tt") && !meta.id.startsWith("kitsu"))) return;
        const stremioType = meta.type === "movie" ? "movie" : "series";
        const metaFilePath = `./meta/${stremioType}/${meta.id}.json`;
        await fs.mkdir(path.dirname(metaFilePath), { recursive: true });
        await fs.writeFile(metaFilePath, JSON.stringify({ meta }, null, 2));
    }

    async populate(year:number, season:Season, type:TitleType) {
        const q = query(year, season, Sorting.POPULARITY_DESC, type);
        const anilist = new Anilist();
        const response = await anilist.fetch(q);
        const results = response?.data?.Page?.media;
        if (!Array.isArray(results)) {
            throw new Error(
                `Unexpected Anilist response shape for ${type}/${season}/${year}: missing data.Page.media`
            );
        }
        for (const anime of results) {
            const originalName = anime.title.english ?? anime.title.romaji;
            let fromAnilist = new IdResolver(IdSource.ANILIST, anime.id, originalName, anime.seasonYear, type, Stremio.removeSeasonDetails);
            let imdbId = await fromAnilist.resolveImdb();
            let id = imdbId;
            if (!imdbId) {
                id = await fromAnilist.resolveKitsu();
            }

            const cinemeta = imdbId?.startsWith("tt") ? await this.fetchCinemeta(type, imdbId) : null;

            const poster = anime.coverImage.extraLarge ?? anime.coverImage.large ?? anime.coverImage.medium ?? anime.bannerImage;
            const background = anime.bannerImage ?? cinemeta?.background ?? (imdbId?.startsWith("tt") ? `https://images.metahub.space/background/medium/${imdbId}/img` : poster);
            const logo = cinemeta?.logo ?? (imdbId?.startsWith("tt") ? `https://images.metahub.space/logo/medium/${imdbId}/img` : undefined);
            const description = cinemeta?.description ?? this.cleanDescription(anime.description);
            const genres = cinemeta?.genres ?? anime.genres ?? [];
            const releaseInfo = cinemeta?.releaseInfo ?? (anime.seasonYear ? String(anime.seasonYear) : undefined);
            const runtime = cinemeta?.runtime;
            const imdbRating = cinemeta?.imdbRating;
            const cast = Array.isArray(cinemeta?.cast) ? cinemeta.cast.slice(0, 3) : undefined;

            const catalogMeta: Meta = {
                id,
                type,
                name: originalName,
                poster,
                background,
                logo,
                description,
                genres,
                releaseInfo,
                runtime,
                imdbRating,
                cast,
            };

            if (type === "movie") {
                catalogMeta.behaviorHints = { defaultVideoId: id };
            }

            this.addMeta(catalogMeta);

            const videos = type === "series"
                ? await this.enrichVideos(cinemeta?.videos, anime.id, originalName, background)
                : cinemeta?.videos;

            await this.saveMetaFile({
                ...catalogMeta,
                name: cinemeta?.name ?? originalName,
                videos,
            });
        }
    }
}

export type CatalogExtra = {
    name: string;
    options: string[];
    isRequired: boolean;
}
export type CatalogDescription = {
    id: string;
    type: TitleType;
    name: string;
    extra: CatalogExtra[];
    extraSupported: string[];
}
enum CatalogType {
    LATEST = "latest",
    ARCHIVE = "archive"
}
type AbstractManifest = {
    id: string;
    version: string;
    name: string;
    description: string;
    logo: string;
    resources: string[];
    types: string[];
    catalogs: CatalogDescription[];
    idPrefixes: string[];
    lastUpdatedAt?: Date;
}
export class Manifest implements AbstractManifest {
    async update(today: Date) {
        this.lastUpdatedAt = today;
        this.resources = ["catalog", "meta"];
        let [major, minor, patch] = this.version.split(".");
        this.version = `${major}.${Number.parseInt(minor)+1}.${patch}`;
        this.years = Manifest.dateToYears(today);
        this.seasons = Manifest.dateToSeasons(today);
        for (const catalog of this.catalogs) {
            if (catalog.name == "Anime Years") {
                catalog.extra[0].options = this.years;
            }
            else if (catalog.name == "Anime Seasons") {
                catalog.extra[0].options = this.seasons;
            }
        }
        await this.writeToFile();
    }

    async writeToFile() {
        await fs.writeFile(this.pathFile, JSON.stringify({
            id: this.id,
            version: this.version,
            name: this.name,
            description: this.description,
            logo: this.logo,
            resources: this.resources,
            types: this.types,
            catalogs: this.catalogs,
            idPrefixes: this.idPrefixes,
            lastUpdatedAt: this.lastUpdatedAt,
        }, null, 2));
    }

    getLastUpdate() : Date {
        return this.lastUpdatedAt;
    }
    private seasons: Season[];
    private years: string[];
    constructor(
        private pathFile: string,
        public id: string,
        public version: string,
        public name: string,
        public description: string,
        public logo: string,
        public resources: string[],
        public types: string[],
        public idPrefixes: string[],
        public catalogs: CatalogDescription[],
        public lastUpdatedAt: Date = new Date(1970, 0, 1)
    ){
        this.resources = ["catalog", "meta"];
        if (catalogs.length == 0) {
            this.catalogs = [];
            this.seasons = Manifest.dateToSeasons(lastUpdatedAt);
            this.years = Manifest.dateToYears(lastUpdatedAt);
            this.addCatalog("series", CatalogType.LATEST);
            this.addCatalog("movie", CatalogType.LATEST);
            this.addCatalog("series", CatalogType.ARCHIVE);
            this.addCatalog("movie", CatalogType.ARCHIVE);
        }
        else {
            this.catalogs = catalogs;
            this.seasons = catalogs.find(catalog => catalog.id == "latest_anime_seasons")?.extra[0].options as Season[];
            this.years = catalogs.find(catalog => catalog.id == "archive_anime_seasons")?.extra[0].options as string[];
        }
    }
    static fromObject(pathFile: string, obj: AbstractManifest) : Manifest {
        return new Manifest(
            pathFile,
            obj.id,
            obj.version,
            obj.name,
            obj.description,
            obj.logo,
            obj.resources,
            obj.types,
            obj.idPrefixes,
            obj.catalogs,
            obj?.lastUpdatedAt
        );
    }
    static default(pathFile: string) : Manifest {
        return Manifest.fromObject(pathFile, {
            id: "animes-season-addon",
            version: "1.2.0",
            name: "Animes' season",
            description: "A catalog addon for the latest anime seasons",
            logo: "https://styles.redditmedia.com/t5_yo4xr/styles/communityIcon_rv2fpnvbmfra1.png",
            resources: ["catalog", "meta"],
            types: ["movie","series"],
            catalogs: [],
            idPrefixes: ["tt","kitsu"]
          } as AbstractManifest);
    }
    static async fromFile(filePath: string) : Promise<Manifest> {
        const manifest = await fs.readFile(filePath, "utf-8");
        const obj = JSON.parse(manifest);
        obj.lastUpdatedAt = new Date(obj.lastUpdatedAt);
        return Manifest.fromObject(filePath, obj);
    }
    getSeasons() : Season[] {
        return this.seasons;
    }
    getYears() : string[] {
        return this.years;
    }
    private static dateToYears(today: Date) : string[] {
        const years = []
        for (let y = today.getFullYear() - 1; y >= 2001; y--) {
            years.push(y.toString());
        }
        return years
    }
    private static dateToSeasons(today: Date) : Season[] {
        const currentMonth = today.getMonth();
        const currentSeason = monthToSeason(currentMonth);
        return createSortedSeasonList(currentSeason);
    }
    private addCatalog(contentType: TitleType, catalogType: CatalogType) {
        this.catalogs.push({
            type: contentType,
            id: catalogType == CatalogType.LATEST ? "latest_anime_seasons" : "archive_anime_seasons",
            name: catalogType == CatalogType.LATEST ? "Anime Seasons" : "Anime Years",
            extra: [{ 
                name: "genre", 
                options: catalogType == CatalogType.LATEST ? this.seasons : this.years, 
                isRequired: catalogType === CatalogType.ARCHIVE}
            ],
            "extraSupported": ["genre"]
          });
    }
}

export class Stremio {
    private static baseDir = ".";
    static async createManifestIfNotExists(filePath: string) : Promise<Manifest> {
        const manifestPath = `${this.baseDir}/${filePath}/manifest.json`;
        const dir = path.dirname(manifestPath);
        let manifest: Manifest;
        try {
            await fs.stat(dir);
            await fs.stat(manifestPath);
            manifest = await Manifest.fromFile(manifestPath);
            console.log(`Manifest found at ${manifestPath}`);
            
        } catch (error) {
            await fs.mkdir(dir, { recursive: true });
            manifest = Manifest.default(manifestPath);
            await manifest.writeToFile();
            console.log(`Manifest created at ${manifestPath}`); 
        }
        return manifest;
    }
    static async createCatalogIfNotExists(filePath: string) : Promise<Catalog> {
        const dir = path.dirname(`${this.baseDir}/catalog/${filePath}`);
        try {
            await fs.stat(dir);
        } catch (error) {
            await fs.mkdir(dir, { recursive: true });
        }
        return new Catalog(`${this.baseDir}/catalog/${filePath}`);
    }
    static removeSeasonDetails(base: string): string {
        const stopWords = [
            "", ":", "season", "arc", "chapters", "chapter", "final", "1st", "2nd", "3rd", "1", "2", "3", 
            "-", "–", "—", "’", "'", "special", "the", "part"
        ];
        for (let index = 4; index < 215; index++) {
            stopWords.push(`${index}`);
            stopWords.push(`${index}th`);
        }
        return base.toLowerCase().split(" ").map(word => word.trim()).filter(word => !stopWords.includes(word)).join(" ");
    }
}
