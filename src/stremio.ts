import { TitleType } from "name-to-imdb";
import { promises as fs } from "fs";
import path from "path";
import { Season, Sorting, createSortedSeasonList, monthToSeason, query } from "./query";
import { Anilist, IdResolver, IdSource } from "./request";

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
    behaviorHints?: {
        defaultVideoId: string;
    }
}

type FribbEntry = {
    anilist_id?: number;
    themoviedb_id?: number;
    imdb_id?: string;
    kitsu_id?: number;
};

export class Catalog {
    private metas: Meta[] = [];
    private static fribbMap: Map<number, FribbEntry> | null = null;

    constructor(private pathFile: string) {}
        
    addMeta(meta: Meta) {
        this.metas.push(meta);
    }

    getMetas() : Meta[] {
        return this.metas;
    }

    async writeToFile() {
        await fs.writeFile(
            this.pathFile,
            JSON.stringify({
                metas: this.metas.filter((m) => m && m.id && (m.id.startsWith("tmdb:") || m.id.startsWith("tt") || m.id.startsWith("kitsu")))
            }, null, 2)
        );
    }

    private cleanDescription(description?: string): string {
        if (!description) return "";
        return description
            .replace(/<br\s*\/?>/gi, " ")
            .replace(/<[^>]*>/g, "")
            .replace(/\s+/g, " ")
            .trim();
    }

    private async getFribbMap(): Promise> {
        if (Catalog.fribbMap) return Catalog.fribbMap;
        const map = new Map<number, FribbEntry>();
        try {
            const res = await (globalThis as any).fetch("https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-full.json");
            if (res.ok) {
                const list: FribbEntry[] = await res.json();
                for (const item of list) {
                    if (typeof item.anilist_id === "number") {
                        map.set(item.anilist_id, item);
                    }
                }
            }
        } catch (err) {
            console.warn("Failed to load Fribb anime-lists, falling back to IdResolver:", err);
        }
        Catalog.fribbMap = map;
        return map;
    }

    async populate(year:number, season:Season, type:TitleType) {
        const q = query(year, season, Sorting.POPULARITY_DESC, type);
        const anilist = new Anilist();
        const response = await anilist.fetch(q);
        const results = response && response.data && response.data.Page ? response.data.Page.media : null;
        if (!Array.isArray(results)) {
            throw new Error("Unexpected Anilist response shape: missing data.Page.media");
        }

        const fribbMap = await this.getFribbMap();

        for (const anime of results) {
            const originalName = anime.title.english || anime.title.romaji;
            const mapped = fribbMap.get(anime.id);

            let id: string | undefined;
            const imdbId = mapped?.imdb_id && mapped.imdb_id.startsWith("tt") ? mapped.imdb_id : undefined;

            if (mapped?.themoviedb_id) {
                id = `tmdb:${mapped.themoviedb_id}`;
            } else if (imdbId) {
                id = imdbId;
            } else if (mapped?.kitsu_id) {
                id = `kitsu:${mapped.kitsu_id}`;
            } else {
                const fromAnilist = new IdResolver(IdSource.ANILIST, anime.id, originalName, anime.seasonYear, type, Stremio.removeSeasonDetails);
                id = (await fromAnilist.resolveImdb()) || (await fromAnilist.resolveKitsu());
            }

            if (!id) continue;

            const poster = anime.coverImage.extraLarge || anime.coverImage.large || anime.coverImage.medium || anime.bannerImage;
            const background = anime.bannerImage || (imdbId ? `https://images.metahub.space/background/medium/${imdbId}/img` : poster);
            const logo = imdbId ? `https://images.metahub.space/logo/medium/${imdbId}/img` : undefined;
            const description = this.cleanDescription(anime.description);
            const genres = anime.genres || [];
            const releaseInfo = anime.seasonYear ? String(anime.seasonYear) : undefined;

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
            };

            if (type === "movie") {
                catalogMeta.behaviorHints = { defaultVideoId: id };
            }

            this.addMeta(catalogMeta);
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
        this.resources = ["catalog"];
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
            resources: ["catalog"],
            types: this.types,
            catalogs: this.catalogs,
            idPrefixes: ["tmdb:", "tt", "kitsu"],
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
        this.resources = ["catalog"];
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
            ["catalog"],
            obj.types,
            ["tmdb:", "tt", "kitsu"],
            obj.catalogs,
            obj ? obj.lastUpdatedAt : undefined
        );
    }
    static default(pathFile: string) : Manifest {
        return Manifest.fromObject(pathFile, {
            id: "animes-season-addon",
            version: "1.23.0",
            name: "Animes' season",
            description: "A catalog addon for the latest anime seasons",
            logo: "https://styles.redditmedia.com/t5_yo4xr/styles/communityIcon_rv2fpnvbmfra1.png",
            resources: ["catalog"],
            types: ["movie","series"],
            catalogs: [],
            idPrefixes: ["tmdb:", "tt", "kitsu"]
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
