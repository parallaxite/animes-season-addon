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
        await fs.writeFile(this.pathFile, JSON.stringify({metas: this.metas.filter((m) => m && m.id && (m.id.startsWith("tt") || m.id.startsWith("kitsu")))}, null, 2));
    }

    cleanDescription(description?: string): string {
        if (!description) return "";
        return description
            .replace(/<br\s*\/?>/gi, " ")
            .replace(/<[^>]*>/g, "")
            .replace(/\s+/g, " ")
            .trim();
    }

    async fetchJson(url: string): Promise<any> {
        try {
            const res = await (globalThis as any).fetch(url);
            if (!res.ok) return null;
            return await res.json();
        } catch {
            return null;
        }
    }

    async fetchEpisodeThumbs(anilistId: number, title: string): Promise<any> {
        const thumbs: any = {};
        const mapJson = await this.fetchJson("https://kitsu.io/api/edge/mappings?filter[externalSite]=anilist/anime&filter[externalId]=" + anilistId + "&include=item");
        const kitsuId = mapJson && mapJson.included && mapJson.included[0] ? mapJson.included[0].id : null;
        if (kitsuId) {
            const epJson = await this.fetchJson("https://kitsu.io/api/edge/anime/" + kitsuId + "/episodes?page[limit]=20&sort=number");
            const list = epJson && epJson.data ? epJson.data : [];
            for (const ep of list) {
                const num = ep && ep.attributes ? ep.attributes.number : null;
                const thumbObj = ep && ep.attributes ? ep.attributes.thumbnail : null;
                const img = thumbObj ? (thumbObj.original || thumbObj.large) : null;
                if (typeof num === "number" && img) thumbs[num] = img;
            }
        }
        if (Object.keys(thumbs).length === 0) {
            const searchJson = await this.fetchJson("https://api.jikan.moe/v4/anime?q=" + encodeURIComponent(title) + "&limit=1");
            const malId = searchJson && searchJson.data && searchJson.data[0] ? searchJson.data[0].mal_id : null;
            if (malId) {
                const vidJson = await this.fetchJson("https://api.jikan.moe/v4/anime/" + malId + "/videos/episodes");
                const list = vidJson && vidJson.data ? vidJson.data : [];
                for (const ep of list) {
                    const num = ep ? ep.mal_id : null;
                    const img = ep && ep.images && ep.images.jpg ? ep.images.jpg.image_url : null;
                    if (typeof num === "number" && img) thumbs[num] = img;
                }
            }
        }
        return thumbs;
    }

    async enrichVideos(videos: any[] | undefined, anilistId: number, title: string, fallbackBg: string): Promise<any[] | undefined> {
        if (!Array.isArray(videos) || videos.length === 0) return videos;
        const missingRegular = videos.filter((v) => v.season > 0 && !v.thumbnail);
        if (missingRegular.length === 0) return videos;

        const externalThumbs = await this.fetchEpisodeThumbs(anilistId, title);
        const missingSeasons = Array.from(new Set(missingRegular.map((v) => Number(v.season)))).sort((a, b) => a - b);
        const match = title.match(/(?:season|s)\s*(\d+)|(\d+)(?:nd|rd|th)\s*season/i);
        const targetSeason = match ? Number(match[1] || match[2]) : missingSeasons[missingSeasons.length - 1];

        return videos.map((v) => {
            if (v.thumbnail) return v;
            const epNum = Number(v.episode || v.number);
            const matchedThumb = Number(v.season) === targetSeason ? externalThumbs[epNum] : undefined;
            return Object.assign({}, v, { thumbnail: matchedThumb || fallbackBg });
        });
    }

    async saveMetaFile(meta: Meta) {
        if (!meta || !meta.id || (!meta.id.startsWith("tt") && !meta.id.startsWith("kitsu"))) return;
        const stremioType = meta.type === "movie" ? "movie" : "series";
        const metaFilePath = "./meta/" + stremioType + "/" + meta.id + ".json";
        await fs.mkdir(path.dirname(metaFilePath), { recursive: true });
        await fs.writeFile(metaFilePath, JSON.stringify({ meta }, null, 2));
    }

    async populate(year:number, season:Season, type:TitleType) {
        const q = query(year, season, Sorting.POPULARITY_DESC, type);
        const anilist = new Anilist();
        const response = await anilist.fetch(q);
        const results = response && response.data && response.data.Page ? response.data.Page.media : null;
        if (!Array.isArray(results)) {
            throw new Error("Unexpected Anilist response shape: missing data.Page.media");
        }
        for (const anime of results) {
            const originalName = anime.title.english || anime.title.romaji;
            let fromAnilist = new IdResolver(IdSource.ANILIST, anime.id, originalName, anime.seasonYear, type, Stremio.removeSeasonDetails);
            let imdbId = await fromAnilist.resolveImdb();

            const stremioType = type === "movie" ? "movie" : "series";
            const cmJson = imdbId && imdbId.startsWith("tt") ? await this.fetchJson("https://v3-cinemeta.strem.io/meta/" + stremioType + "/" + imdbId + ".json") : null;
            const rawCinemeta = cmJson ? cmJson.meta : null;

            const isValidAnime = rawCinemeta && Array.isArray(rawCinemeta.genres) && rawCinemeta.genres.includes("Animation");
            const cinemeta = isValidAnime ? rawCinemeta : null;
            if (imdbId && !isValidAnime) {
                imdbId = undefined as any;
            }

            const id = imdbId || await fromAnilist.resolveKitsu();
            const poster = anime.coverImage.extraLarge || anime.coverImage.large || anime.coverImage.medium || anime.bannerImage;
            const background = anime.bannerImage || (cinemeta && cinemeta.background) || (imdbId && imdbId.startsWith("tt") ? "https://images.metahub.space/background/medium/" + imdbId + "/img" : poster);
            const logo = (cinemeta && cinemeta.logo) || (imdbId && imdbId.startsWith("tt") ? "https://images.metahub.space/logo/medium/" + imdbId + "/img" : undefined);
            const description = (cinemeta && cinemeta.description) || this.cleanDescription(anime.description);
            const genres = (cinemeta && cinemeta.genres) || anime.genres || [];
            const releaseInfo = (cinemeta && cinemeta.releaseInfo) || (anime.seasonYear ? String(anime.seasonYear) : undefined);
            const runtime = cinemeta ? cinemeta.runtime : undefined;
            const imdbRating = cinemeta ? cinemeta.imdbRating : undefined;
            const cast = cinemeta && Array.isArray(cinemeta.cast) ? cinemeta.cast.slice(0, 3) : undefined;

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
                ? await this.enrichVideos(cinemeta ? cinemeta.videos : undefined, anime.id, originalName, background)
                : (cinemeta ? cinemeta.videos : undefined);

            await this.saveMetaFile(Object.assign({}, catalogMeta, {
                name: (cinemeta && cinemeta.name) || originalName,
                videos,
            }));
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
        this.version = major + "." + (Number.parseInt(minor) + 1) + "." + patch;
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
            obj ? obj.lastUpdatedAt : undefined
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
        const manifestPath = this.baseDir + "/" + filePath + "/manifest.json";
        const dir = path.dirname(manifestPath);
        let manifest: Manifest;
        try {
            await fs.stat(dir);
            await fs.stat(manifestPath);
            manifest = await Manifest.fromFile(manifestPath);
            console.log("Manifest found at " + manifestPath);
            
        } catch (error) {
            await fs.mkdir(dir, { recursive: true });
            manifest = Manifest.default(manifestPath);
            await manifest.writeToFile();
            console.log("Manifest created at " + manifestPath); 
        }
        return manifest;
    }
    static async createCatalogIfNotExists(filePath: string) : Promise<Catalog> {
        const dir = path.dirname(this.baseDir + "/catalog/" + filePath);
        try {
            await fs.stat(dir);
        } catch (error) {
            await fs.mkdir(dir, { recursive: true });
        }
        return new Catalog(this.baseDir + "/catalog/" + filePath);
    }
    static removeSeasonDetails(base: string): string {
        const stopWords = [
            "", ":", "season", "arc", "chapters", "chapter", "final", "1st", "2nd", "3rd", "1", "2", "3", 
            "-", "–", "—", "’", "'", "special", "the", "part"
        ];
        for (let index = 4; index < 215; index++) {
            stopWords.push(String(index));
            stopWords.push(String(index) + "th");
        }
        return base.toLowerCase().split(" ").map(word => word.trim()).filter(word => !stopWords.includes(word)).join(" ");
    }
}
