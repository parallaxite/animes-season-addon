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

    async fetchCinemeta(type: TitleType, imdbId: string): Promise<any> {
        try {
            const stremioType = type === "movie" ? "movie" : "series";
            const url = "https://v3-cinemeta.strem.io/meta/" + stremioType + "/" + imdbId + ".json";
            const res = await (globalThis as any).fetch(url);
            if (!res.ok) return null;
            const json = await res.json();
            return json?.meta ?? null;
        } catch {
            return null;
        }
    }

    async fetchKitsuEpisodeThumbs(anilistId: number): Promise<any> {
        const thumbs: any = {};
        try {
            const mapUrl = "https://kitsu.io/api/edge/mappings?filter[externalSite]=anilist/anime&filter[externalId]=" + anilistId + "&include=item";
            const mapRes = await (globalThis as any).fetch(mapUrl);
            if (!mapRes.ok) return thumbs;
            const mapJson = await mapRes.json();
            const kitsuId = mapJson?.included?.[0]?.id;
            if (!kitsuId) return thumbs;

            const epUrl = "https://kitsu.io/api/edge/anime/" + kitsuId + "/episodes?page[limit]=20&sort=number";
            const epRes = await (globalThis as any).fetch(epUrl);
            if (!epRes.ok) return thumbs;
            const epJson = await epRes.json();
            for (const ep of epJson?.data ?? []) {
                const num = ep?.attributes?.number;
                const img = ep?.attributes?.thumbnail?.original ?? ep?.attributes?.thumbnail?.large;
                if (typeof num === "number" && img) {
                    thumbs[num] = img;
                }
            }
        } catch {}
        return thumbs;
    }

    async fetchJikanEpisodeThumbs(title: string): Promise<any> {
        const thumbs: any = {};
        try {
            const searchUrl = "https://api.jikan.moe/v4/anime?q=" + encodeURIComponent(title) + "&limit=1";
            const searchRes = await (globalThis as any).fetch(searchUrl);
            if (!searchRes.ok) return thumbs;
            const searchJson = await searchRes.json();
            const malId = searchJson?.data?.[0]?.mal_id;
            if (!malId) return thumbs;

            const vidUrl = "https://api.jikan.moe/v4/anime/" + malId + "/videos/episodes";
            const vidRes = await (globalThis as any).fetch(vidUrl);
            if (!vidRes.ok) return thumbs;
            const vidJson = await vidRes.json();
            for (const ep of vidJson?.data ?? []) {
                const num = ep?.mal_id;
                const img = ep?.images?.jpg?.image_url;
                if (typeof num === "number" && img) {
                    thumbs[num] = img;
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
        if (Object.keys(externalThumbs).length === 0) {
            externalThumbs = await this.fetchJikanEpisodeThumbs(title);
        }

        const missingSeasons = Array.from(new Set(missingRegular.map((v) => v.season))).sort((a, b) => a - b);
        const targetSeason = this.detectSeasonNumber(title) ?? missingSeasons[missingSeasons.length - 1];

        return videos.map((v) => {
            if (v.thumbnail) return v;
            const epNum = Number(v.episode ?? v.number);
            const matchedThumb = v.season === targetSeason ? externalThumbs[epNum] : undefined;
            return {
                ...
