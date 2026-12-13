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

type FribbEntry = {
    anilist_id?: number;
    imdb_id?: string;
    themoviedb_id?: number;
}

export class Catalog {
    private metas: Meta[] = [];
    private static fribbCache: Map<number, FribbEntry> | null = null;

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
        if (Catalog.fribbCache) {
            return Catalog.fribbCache;
        }
        const map = new Map<number, FribbEntry>();
        try {
            const res = await (globalThis as any).fetch("https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-full.json");
            if (res && res.ok) {
                const list = await res.json();
                if (Array.isArray(list)) {
                    for (const entry of list) {
                        if (typeof entry.anilist_id === "number") {
                            map.set(entry.anilist_id, {
                                anilist_id: entry.anilist_id,
                                imdb_id: typeof entry.imdb_id === "string" && entry.imdb_id.startsWith("tt") ? entry.imdb_id : undefined,
                                themoviedb_id: typeof entry.themoviedb_id === "number" ? entry.themoviedb_id : undefined
                            });
                        }
                    }
                }
            }
        } catch {
            // Fallback ke IdResolver jika gagal mengunduh daftar pemetaan
        }
        Catalog.fribbCache = map;
        return map;
    }

    private async isValidTmdbSeries(tmdbId: number): Promise<boolean> {
        try {
            const res = await (globalThis as any).fetch(`https://94c8cb9f702d-tmdb-addon.baby-beamup.club/meta/series/tmdb:${tmdbId}.json`);
            if (!res || !res.ok) return false;
            const json = await res.json();
            return Boolean(json && json.meta && json.meta.id && json.meta.name);
        } catch {
            return false;
        }
    }

    private async isValidAnimeImdb(imdbId: string, type: TitleType): Promise<boolean> {
        try {
            const stremioType = type === "movie" ? "movie" : "series";
            const res = await (globalThis as any).fetch(`https://v3-cinemeta.strem.io/meta/${stremioType}/${imdbId}.json`);
            if (!res || !res.ok) return false;
            const json = await res.json();
            const genres = json && json.meta && json.meta.genres;
            return Array.isArray(genres) && genres.includes("Animation");
        } catch {
            return false;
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
        const fribbMap = await this.getFribbMap();

        for (const anime of results) {
            const originalName = anime.title.english || anime.title.romaji;
            const fromAnilist = new IdResolver(IdSource.ANILIST, anime.id, originalName, anime.seasonYear, type, Stremio.removeSeasonDetails);
            const fribbEntry = fribbMap.get(anime.id);

            let resolvedId: string | undefined;

            // 1. Prioritas utama: TMDB ID jika valid di TMDB Addon (punya thumbnail episode Season 2+)
            if (fribbEntry && fribbEntry.themoviedb_id) {
                const isTmdbReady = await this.isValidTmdbSeries(fribbEntry.themoviedb_id);
                if (isTmdbReady) {
                    resolvedId = `tmdb:${fribbEntry.themoviedb_id}`;
                }
            }

            // 2. Fallback ke IMDb (dengan filter Animation agar tidak nyasar ke dorama)
            let imdbId: string | undefined = fribbEntry?.imdb_id || (await fromAnilist.resolveImdb());
            if (imdbId && imdbId.startsWith("tt")) {
                const isAnime = await this.isValidAnimeImdb(imdbId, type);
                if (!isAnime) {
                    imdbId = undefined;
                }
            }

            // 3. Fallback terakhir ke Kitsu jika TMDB dan IMDb belum tersedia
            const id = resolvedId || imdbId || (await fromAnilist.resolveKitsu());
            if (!id) continue;

            const poster = anime.coverImage.extraLarge || anime.coverImage.large || anime.coverImage.medium;
            const background = anime.bannerImage || (imdbId ? "https://images.metahub.space/background/medium/" + imdbId + "/img" : undefined);
            const logo = imdbId ? "https://images.metahub.space/logo/medium/" + imdbId + "/img" : undefined;

            const catalogMeta: Meta = {
                id,
                type,
                name: originalName,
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
        const minor = parts[1] || "28";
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
            ["tmdb:", "tt", "kitsu"],
            obj.catalogs,
            obj ? obj.lastUpdatedAt : undefined
        );
    }
    static default(pathFile: string) : Manifest {
        return Manifest.fromObject(pathFile, {
            id: "animes-season-addon",
            version: "1.29.0",
            name: "Animes' season",
            description: "A catalog addon for the latest anime seasons",
            logo: "https://styles.redditmedia.com/t5_yo4xr/styles/communityIcon_rv2fpnvbmfra1.png",
            resources: ["catalog"],
            types: ["series"],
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
