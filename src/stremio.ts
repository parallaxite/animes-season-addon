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

export type ActiveSeasonTarget = {
    id: string;
    season: Season;
    year: number;
    label: string;
}

let cachedFribbLookup: any = null;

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
        await fs.writeFile(
            this.pathFile,
            JSON.stringify({
                metas: this.metas.filter((m) => m && m.id && (m.id.startsWith("tt") || m.id.startsWith("kitsu")))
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

    private async isImageReachable(url?: string): Promise<boolean> {
        if (!url) return false;
        try {
            const res = await (globalThis as any).fetch(url, { method: "HEAD" });
            return Boolean(res && res.ok);
        } catch {
            return false;
        }
    }

    private async fetchCinemetaInfo(imdbId: string, type: TitleType): Promise<any> {
        try {
            const stremioType = type === "movie" ? "movie" : "series";
            const res = await (globalThis as any).fetch(`https://v3-cinemeta.strem.io/meta/${stremioType}/${imdbId}.json`);
            if (!res || !res.ok) return null;
            const json = await res.json();
            return json && json.meta ? json.meta : null;
        } catch {
            return null;
        }
    }

    private async fetchKitsuInfo(kitsuId: number | string): Promise<any> {
        try {
            const cleanId = String(kitsuId).replace("kitsu:", "");
            const res = await (globalThis as any).fetch(`https://kitsu.io/api/edge/anime/${cleanId}`);
            if (!res || !res.ok) return null;
            const json = await res.json();
            return json && json.data && json.data.attributes ? json.data.attributes : null;
        } catch {
            return null;
        }
    }

    async populate(year: number, season: Season, type: TitleType) {
        const q = query(year, season, Sorting.POPULARITY_DESC, type);
        const anilist = new Anilist();
        const response = await anilist.fetch(q);
        const results = response && response.data && response.data.Page ? response.data.Page.media : null;
        if (!Array.isArray(results)) {
            throw new Error("Unexpected Anilist response shape: missing data.Page.media");
        }

        if (!cachedFribbLookup) {
            cachedFribbLookup = {};
            try {
                const res = await (globalThis as any).fetch("https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-full.json");
                if (res && res.ok) {
                    const list = await res.json();
                    if (Array.isArray(list)) {
                        for (const item of list) {
                            if (item && typeof item.anilist_id === "number") {
                                cachedFribbLookup[item.anilist_id] = item;
                            }
                        }
                    }
                }
            } catch {
                // Fallback ke IdResolver
            }
        }

        for (const anime of results) {
            const searchName = anime.title.english || anime.title.romaji;
            const fromAnilist = new IdResolver(IdSource.ANILIST, anime.id, searchName, anime.seasonYear, type, Stremio.removeSeasonDetails);
            const fribbItem = cachedFribbLookup[anime.id];

            const fribbImdb = fribbItem && typeof fribbItem.imdb_id === "string" && fribbItem.imdb_id.startsWith("tt") ? fribbItem.imdb_id : undefined;
            let imdbId: string | undefined = fribbImdb || (await fromAnilist.resolveImdb());
            let cinemetaMeta: any = null;

            if (imdbId && imdbId.startsWith("tt")) {
                cinemetaMeta = await this.fetchCinemetaInfo(imdbId, type);
                const genres = cinemetaMeta && cinemetaMeta.genres;
                const isAnime = Array.isArray(genres) && genres.includes("Animation");
                if (!isAnime) {
                    imdbId = undefined;
                    cinemetaMeta = null;
                }
            }

            const kitsuResolved = fribbItem && fribbItem.kitsu_id ? `kitsu:${fribbItem.kitsu_id}` : (await fromAnilist.resolveKitsu());
            const id = imdbId || kitsuResolved;
            if (!id) continue;

            // Ambil data Kitsu jika judul Inggris atau banner widescreen belum tersedia
            let kitsuAttrs: any = null;
            const needsEnglishTitle = !anime.title.english;
            const needsBanner = !anime.bannerImage && !(cinemetaMeta && cinemetaMeta.background);

            if ((needsEnglishTitle || needsBanner) && kitsuResolved) {
                kitsuAttrs = await this.fetchKitsuInfo(kitsuResolved);
            }

            // 1. Prioritaskan Judul Bahasa Inggris
            const kitsuEnglish = kitsuAttrs && kitsuAttrs.titles ? (kitsuAttrs.titles.en || kitsuAttrs.titles.en_us) : undefined;
            const cinemetaEnglish = cinemetaMeta && typeof cinemetaMeta.name === "string" ? cinemetaMeta.name : undefined;
            const displayName = anime.title.english || cinemetaEnglish || kitsuEnglish || anime.title.romaji;

            // 2. Prioritaskan Background Widescreen Resolusi Tinggi (Anti-Buram)
            let background: string | undefined = anime.bannerImage || undefined;

            if (!background && cinemetaMeta && cinemetaMeta.background) {
                if (await this.isImageReachable(cinemetaMeta.background)) {
                    background = cinemetaMeta.background;
                }
            }

            if (!background && kitsuAttrs && kitsuAttrs.coverImage) {
                background = kitsuAttrs.coverImage.original || kitsuAttrs.coverImage.large || undefined;
            }

            if (!background && imdbId) {
                const largeMetahubBg = `https://images.metahub.space/background/large/${imdbId}/img`;
                if (await this.isImageReachable(largeMetahubBg)) {
                    background = largeMetahubBg;
                }
            }

            const poster = anime.coverImage.extraLarge || anime.coverImage.large || anime.coverImage.medium;
            const logo = imdbId ? `https://images.metahub.space/logo/medium/${imdbId}/img` : undefined;

            const catalogMeta: Meta = {
                id,
                type,
                name: displayName,
                poster,
                background,
                logo,
                description: this.cleanDescription(anime.description),
                genres: anime.genres || [],
                releaseInfo: anime.seasonYear ? String(anime.seasonYear) : undefined,
            };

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
    bumpPatchVersion() {
        const parts = this.version.split(".");
        const major = parts[0] || "1";
        const minor = parts[1] || "30";
        const patch = Number.parseInt(parts[2] || "0") + 1;
        this.version = major + "." + minor + "." + patch;
    }

    private static formatSeasonLabel(season: Season): string {
        return season.charAt(0).toUpperCase() + season.slice(1).toLowerCase();
    }

    static getTwoSeasonTargets(today: Date): ActiveSeasonTarget[] {
        const year = today.getFullYear();
        const month = today.getMonth();

        let currentSeason: Season;
        let currentYear = year;
        let nextSeason: Season;
        let nextYear = year;

        if (month <= 2) {
            currentSeason = Season.WINTER;
            nextSeason = Season.SPRING;
        } else if (month <= 5) {
            currentSeason = Season.SPRING;
            nextSeason = Season.SUMMER;
        } else if (month <= 8) {
            currentSeason = Season.SUMMER;
            nextSeason = Season.FALL;
        } else {
            currentSeason = Season.FALL;
            nextSeason = Season.WINTER;
            nextYear = year + 1;
        }

        return [
            {
                id: "next_anime_season",
                season: nextSeason,
                year: nextYear,
                label: `Anime ${Manifest.formatSeasonLabel(nextSeason)} ${nextYear}`
            },
            {
                id: "current_anime_season",
                season: currentSeason,
                year: currentYear,
                label: `Anime ${Manifest.formatSeasonLabel(currentSeason)} ${currentYear}`
            }
        ];
    }

    syncCatalogStructure(today: Date) {
        this.years = Manifest.dateToYears(today);
        this.seasons = Manifest.dateToSeasons(today);
        const targets = Manifest.getTwoSeasonTargets(today);

        this.catalogs = [
            ...targets.map((target) => ({
                type: "series" as TitleType,
                id: target.id,
                name: target.label,
                extra: [],
                extraSupported: []
            })),
            {
                type: "series" as TitleType,
                id: "archive_anime_seasons",
                name: "Anime Years",
                extra: [{ name: "genre", options: this.years, isRequired: true }],
                extraSupported: ["genre"]
            }
        ];
    }

    async update(today: Date) {
        this.lastUpdatedAt = today;
        this.resources = ["catalog"];
        this.types = ["series"];
        let [major, minor, patch] = this.version.split(".");
        this.version = major + "." + (Number.parseInt(minor) + 1) + "." + patch;
        this.syncCatalogStructure(today);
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
            types: ["series"],
            catalogs: this.catalogs,
            idPrefixes: ["tt", "kitsu"],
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
        this.types = ["series"];
        this.seasons = Manifest.dateToSeasons(lastUpdatedAt);
        this.years = Manifest.dateToYears(lastUpdatedAt);
        if (catalogs.length == 0) {
            this.syncCatalogStructure(lastUpdatedAt);
        } else {
            this.catalogs = catalogs;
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
            ["series"],
            ["tt", "kitsu"],
            obj.catalogs,
            obj ? obj.lastUpdatedAt : undefined
        );
    }
    static default(pathFile: string) : Manifest {
        return Manifest.fromObject(pathFile, {
            id: "animes-season-addon",
            version: "1.31.0",
            name: "Animes' season",
            description: "A catalog addon for the latest anime seasons",
            logo: "https://styles.redditmedia.com/t5_yo4xr/styles/communityIcon_rv2fpnvbmfra1.png",
            resources: ["catalog"],
            types: ["series"],
            catalogs: [],
            idPrefixes: ["tt", "kitsu"]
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
