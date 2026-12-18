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
let cachedImdbToTmdb: any = null;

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
        const validMetas = this.metas.filter(
            (m) => m && m.id && (m.id.startsWith("tt") || /^tmdb:\d+$/.test(m.id) || m.id.startsWith("kitsu"))
        );

        await fs.writeFile(
            this.pathFile,
            JSON.stringify({
                metas: validMetas
            }, null, 2)
        );
    }

    private extractValidTmdbId(raw: any): number | undefined {
        if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
            return raw;
        }
        if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
            const num = Number.parseInt(raw.trim(), 10);
            return num > 0 ? num : undefined;
        }
        if (Array.isArray(raw)) {
            for (const entry of raw) {
                const valid = this.extractValidTmdbId(entry);
                if (valid) return valid;
            }
        }
        return undefined;
    }

    private getTmdbApiKey(): string | undefined {
        const env = (globalThis as any).process && (globalThis as any).process.env;
        const key = env && typeof env.TMDB_API_KEY === "string" ? env.TMDB_API_KEY.trim() : "";
        return key || undefined;
    }

    private cleanDescription(description?: string): string {
        if (!description) return "";
        return description
            .replace(/<br\s*\/?>/gi, " ")
            .replace(/<[^>]*>/g, "")
            .replace(/\s+/g, " ")
            .trim();
    }

    private sleep(ms: number): Promise<void> {
        return new Promise((resolve) => setTimeout(resolve, ms));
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

    private buildAnilistReleaseIso(anime: any): string | undefined {
        if (anime && anime.nextAiringEpisode && typeof anime.nextAiringEpisode.airingAt === "number") {
            return new Date(anime.nextAiringEpisode.airingAt * 1000).toISOString();
        }
        const sd = anime && anime.startDate;
        if (sd && typeof sd.year === "number" && sd.year > 2000) {
            const m = typeof sd.month === "number" && sd.month >= 1 && sd.month <= 12 ? sd.month : 1;
            const d = typeof sd.day === "number" && sd.day >= 1 && sd.day <= 31 ? sd.day : 1;
            const mm = String(m).padStart(2, "0");
            const dd = String(d).padStart(2, "0");
            return `${sd.year}-${mm}-${dd}T00:00:00.000Z`;
        }
        return undefined;
    }

    private detectExplicitSeasonNumber(titles: string[]): number | undefined {
        for (const raw of titles) {
            if (!raw) continue;
            const m1 = raw.match(/(?:Season|Part|Cour)\s*(\d+)/i);
            if (m1) return Number.parseInt(m1[1], 10);
            const m2 = raw.match(/(\d+)(?:nd|rd|th)\s*Season/i);
            if (m2) return Number.parseInt(m2[1], 10);
        }
        return undefined;
    }

    private async buildAndSaveHybridMeta(
        tmdbNum: number,
        baseMeta: Meta,
        anime: any,
        titles: string[]
    ): Promise<void> {
        const apiKey = this.getTmdbApiKey();
        if (!apiKey || baseMeta.type !== "series") return;

        try {
            const tvUrl = `https://api.themoviedb.org/3/tv/${tmdbNum}?api_key=${encodeURIComponent(apiKey)}&append_to_response=external_ids,credits,videos`;
            const tvRes = await (globalThis as any).fetch(tvUrl);
            if (!tvRes || !tvRes.ok) return;

            const tvData = await tvRes.json();
            const seasons = Array.isArray(tvData.seasons) ? tvData.seasons : [];
            const regularSeasons = seasons
                .filter((s: any) => s && typeof s.season_number === "number" && s.season_number >= 1 && (s.episode_count || 0) > 0)
                .sort((a: any, b: any) => a.season_number - b.season_number);

            const videos: any[] = [];
            let maxTmdbSeason = 0;
            let latestTmdbTime = 0;
            const nowMs = Date.now();

            for (const s of regularSeasons) {
                const sNum = s.season_number;
                if (sNum > maxTmdbSeason) maxTmdbSeason = sNum;

                if (s.air_date) {
                    const t = Date.parse(s.air_date);
                    if (!Number.isNaN(t) && t > latestTmdbTime) latestTmdbTime = t;
                }

                await this.sleep(50);
                const sUrl = `https://api.themoviedb.org/3/tv/${tmdbNum}/season/${sNum}?api_key=${encodeURIComponent(apiKey)}`;
                const sRes = await (globalThis as any).fetch(sUrl);
                if (!sRes || !sRes.ok) continue;

                const sData = await sRes.json();
                const episodes = Array.isArray(sData.episodes) ? sData.episodes : [];

                for (const ep of episodes) {
                    if (!ep || typeof ep.episode_number !== "number") continue;
                    let releasedIso: string | undefined = undefined;
                    let isAired = false;

                    if (ep.air_date) {
                        const parsed = Date.parse(`${ep.air_date}T00:00:00.000Z`);
                        if (!Number.isNaN(parsed)) {
                            releasedIso = new Date(parsed).toISOString();
                            if (parsed > latestTmdbTime) latestTmdbTime = parsed;
                            isAired = parsed <= nowMs;
                        }
                    }

                    videos.push({
                        id: `tmdb:${tmdbNum}:${sNum}:${ep.episode_number}`,
                        title: ep.name || `Episode ${ep.episode_number}`,
                        season: sNum,
                        episode: ep.episode_number,
                        released: releasedIso,
                        overview: ep.overview || undefined,
                        thumbnail: (isAired && ep.still_path) ? `https://image.tmdb.org/t/p/w500${ep.still_path}` : undefined,
                    });
                }
            }

            // Cek apakah AniList punya season/sekuel lebih baru yang belum dibuatkan tab-nya di TMDB
            const anilistReleaseIso = this.buildAnilistReleaseIso(anime);
            const explicitSeason = this.detectExplicitSeasonNumber(titles);
            const anilistTime = anilistReleaseIso ? Date.parse(anilistReleaseIso) : Number.NaN;
            const sixtyDaysMs = 60 * 24 * 60 * 60 * 1000;

            const isNewerThanTmdb =
                !Number.isNaN(anilistTime) &&
                (maxTmdbSeason === 0 || anilistTime > latestTmdbTime + sixtyDaysMs);
            const hasHigherExplicitSeason =
                typeof explicitSeason === "number" && explicitSeason > maxTmdbSeason;

            if (isNewerThanTmdb || hasHigherExplicitSeason) {
                const targetSeasonNum = hasHigherExplicitSeason ? explicitSeason! : maxTmdbSeason + 1;
                const fallbackFutureIso = `${anime.seasonYear || new Date().getFullYear() + 1}-01-01T00:00:00.000Z`;
                videos.push({
                    id: `tmdb:${tmdbNum}:${targetSeasonNum}:1`,
                    title: anilistReleaseIso ? "Episode 1" : "Episode 1 (TBA)",
                    season: targetSeasonNum,
                    episode: 1,
                    released: anilistReleaseIso || fallbackFutureIso,
                    overview: this.cleanDescription(anime.description) || "Upcoming season scheduled on AniList.",
                });
            } else if (videos.length === 1 && !videos[0].released && anilistReleaseIso) {
                videos[0].released = anilistReleaseIso;
            }

            const tmdbBackdrop = tvData.backdrop_path
                ? `https://image.tmdb.org/t/p/original${tvData.backdrop_path}`
                : baseMeta.background;
            const tmdbPoster = tvData.poster_path
                ? `https://image.tmdb.org/t/p/w780${tvData.poster_path}`
                : baseMeta.poster;
            const castList = tvData.credits && Array.isArray(tvData.credits.cast)
                ? tvData.credits.cast.slice(0, 8).map((c: any) => c.name).filter(Boolean)
                : undefined;
            const tmdbRating = typeof tvData.vote_average === "number" && tvData.vote_average > 0
                ? tvData.vote_average.toFixed(1)
                : undefined;

            const fullMeta = {
                id: `tmdb:${tmdbNum}`,
                imdb_id: tvData.external_ids && tvData.external_ids.imdb_id ? tvData.external_ids.imdb_id : undefined,
                type: "series",
                name: tvData.name || baseMeta.name,
                poster: tmdbPoster,
                background: tmdbBackdrop,
                logo: baseMeta.logo,
                description: tvData.overview || baseMeta.description,
                genres: Array.isArray(tvData.genres) && tvData.genres.length > 0
                    ? tvData.genres.map((g: any) => g.name)
                    : baseMeta.genres,
                releaseInfo: tvData.first_air_date ? tvData.first_air_date.slice(0, 4) : baseMeta.releaseInfo,
                imdbRating: tmdbRating,
                cast: castList,
                videos,
                behaviorHints: {
                    defaultVideoId: null,
                    hasScheduledVideos: true,
                },
            };

            const metaDir = path.join(".", "meta", "series");
            await fs.mkdir(metaDir, { recursive: true });
            await fs.writeFile(
                path.join(metaDir, `tmdb:${tmdbNum}.json`),
                JSON.stringify({ meta: fullMeta }, null, 2)
            );
        } catch {
            // Jika gagal fetch detail TMDB, biarkan fallback ke tmdb-addon
        }
    }

    private async fetchAnilistExtraMap(ids: number[]): Promise<any> {
        const extraMap: any = {};
        if (!ids || ids.length === 0) return extraMap;
        try {
            const gql = `
                query ($ids: [Int]) {
                    Page(perPage: 50) {
                        media(id_in: $ids, type: ANIME) {
                            id
                            idMal
                            synonyms
                            trailer {
                                id
                                site
                            }
                        }
                    }
                }
            `;
            const res = await (globalThis as any).fetch("https://graphql.anilist.co", {
                method: "POST",
                headers: { "Content-Type": "application/json", "Accept": "application/json" },
                body: JSON.stringify({ query: gql, variables: { ids } })
            });
            if (res && res.ok) {
                const json = await res.json();
                const mediaList = json && json.data && json.data.Page ? json.data.Page.media : [];
                if (Array.isArray(mediaList)) {
                    for (const item of mediaList) {
                        if (item && typeof item.id === "number") {
                            extraMap[item.id] = item;
                        }
                    }
                }
            }
        } catch {
            // Abaikan jika gagal
        }
        return extraMap;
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

    private async searchCinemetaImdb(title: string, year: number, type: TitleType): Promise<string | undefined> {
        if (!title) return undefined;
        try {
            const stremioType = type === "movie" ? "movie" : "series";
            const url = `https://v3-cinemeta.strem.io/catalog/${stremioType}/top/search=${encodeURIComponent(title)}.json`;
            const res = await (globalThis as any).fetch(url);
            if (!res || !res.ok) return undefined;
            const json = await res.json();
            const metas = json && Array.isArray(json.metas) ? json.metas : [];
            const targetNorm = title.toLowerCase().replace(/[^a-z0-9]/g, "");

            for (const m of metas) {
                if (!m || typeof m.id !== "string" || !m.id.startsWith("tt")) continue;
                const candidateNorm = String(m.name || "").toLowerCase().replace(/[^a-z0-9]/g, "");
                const releaseStr = String(m.releaseInfo || "");
                const yearMatch =
                    !year ||
                    !releaseStr ||
                    releaseStr.includes(String(year)) ||
                    releaseStr.includes(String(year - 1)) ||
                    releaseStr.includes(String(year + 1));
                if (yearMatch && candidateNorm === targetNorm) {
                    return m.id;
                }
            }
        } catch {
            // Abaikan jika gagal search Cinemeta
        }
        return undefined;
    }

    private generateTitleVariants(titles: string[]): string[] {
        const variants = new Set<string>();
        for (const raw of titles) {
            if (typeof raw !== "string") continue;
            const trimmed = raw.trim();
            if (!trimmed) continue;
            variants.add(trimmed);

            const strippedSeason = trimmed
                .replace(/[:\-–—]?\s*(Season\s*\d+|2nd\s*Season|3rd\s*Season|4th\s*Season|5th\s*Season|Final\s*Season|Part\s*\d+|Cour\s*\d+|II|III|IV|V|\d+)$/i, "")
                .trim();
            if (strippedSeason) variants.add(strippedSeason);

            if (strippedSeason.includes(":")) {
                const beforeColon = strippedSeason.split(":")[0].trim();
                if (beforeColon.length >= 4) variants.add(beforeColon);
            }
        }
        return Array.from(variants);
    }

    private async resolveTmdbViaApi(
        imdbId: string | undefined,
        titles: string[],
        year: number,
        type: TitleType
    ): Promise<number | undefined> {
        const apiKey = this.getTmdbApiKey();
        if (!apiKey) return undefined;

        const isMovie = type === "movie";

        if (imdbId && imdbId.startsWith("tt")) {
            try {
                const findUrl = `https://api.themoviedb.org/3/find/${encodeURIComponent(imdbId)}?external_source=imdb_id&api_key=${encodeURIComponent(apiKey)}`;
                const res = await (globalThis as any).fetch(findUrl);
                if (res && res.ok) {
                    const data = await res.json();
                    const list = isMovie ? data.movie_results : data.tv_results;
                    if (Array.isArray(list) && list.length > 0) {
                        const validId = this.extractValidTmdbId(list[0].id);
                        if (validId) return validId;
                    }
                }
            } catch {
                // Lanjut ke pencarian judul
            }
        }

        const endpoint = isMovie ? "movie" : "tv";
        const searchVariants = this.generateTitleVariants(titles);

        for (const cleanTitle of searchVariants) {
            try {
                const searchUrl = `https://api.themoviedb.org/3/search/${endpoint}?query=${encodeURIComponent(cleanTitle)}&include_adult=false&api_key=${encodeURIComponent(apiKey)}`;
                const res = await (globalThis as any).fetch(searchUrl);
                if (!res || !res.ok) continue;

                const data = await res.json();
                const results = data && Array.isArray(data.results) ? data.results : [];
                const targetNorm = cleanTitle.toLowerCase().replace(/[^a-z0-9]/g, "");

                const animeCandidates = results.filter((r: any) => {
                    const hasAnimGenre = Array.isArray(r.genre_ids) && r.genre_ids.includes(16);
                    const isJp = Array.isArray(r.origin_country) ? r.origin_country.includes("JP") : r.original_language === "ja";
                    return hasAnimGenre || isJp;
                });
                if (animeCandidates.length === 0) continue;

                for (const item of animeCandidates) {
                    const nameNorm = String(item.name || item.title || "").toLowerCase().replace(/[^a-z0-9]/g, "");
                    const origNorm = String(item.original_name || item.original_title || "").toLowerCase().replace(/[^a-z0-9]/g, "");
                    const dateStr = String(item.first_air_date || item.release_date || "");
                    const itemYear = dateStr ? Number.parseInt(dateStr.slice(0, 4)) : 0;
                    const yearOk = !year || !itemYear || Math.abs(itemYear - year) <= 1;

                    if (yearOk && (nameNorm === targetNorm || origNorm === targetNorm)) {
                        const validId = this.extractValidTmdbId(item.id);
                        if (validId) return validId;
                    }
                }

                for (const item of animeCandidates) {
                    const nameNorm = String(item.name || item.title || "").toLowerCase().replace(/[^a-z0-9]/g, "");
                    const origNorm = String(item.original_name || item.original_title || "").toLowerCase().replace(/[^a-z0-9]/g, "");
                    const isJp = Array.isArray(item.origin_country) ? item.origin_country.includes("JP") : item.original_language === "ja";

                    if (isJp && (nameNorm === targetNorm || origNorm === targetNorm)) {
                        const validId = this.extractValidTmdbId(item.id);
                        if (validId) return validId;
                    }
                }
            } catch {
                // Coba kandidat judul berikutnya
            }
        }

        return undefined;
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

    private async fetchJikanInfo(idMal: number): Promise<any> {
        try {
            await this.sleep(380);
            const res = await (globalThis as any).fetch(`https://api.jikan.moe/v4/anime/${idMal}`);
            if (!res || !res.ok) return null;
            const json = await res.json();
            return json && json.data ? json.data : null;
        } catch {
            return null;
        }
    }

    private async resolveYoutubeBanner(videoId?: string): Promise<string | undefined> {
        if (!videoId) return undefined;
        const maxRes = `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`;
        if (await this.isImageReachable(maxRes)) {
            return maxRes;
        }
        const hqRes = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
        if (await this.isImageReachable(hqRes)) {
            return hqRes;
        }
        return undefined;
    }

    private pickEnglishFromSynonyms(synonyms: any, romaji: string): string | undefined {
        if (!Array.isArray(synonyms)) return undefined;
        const romajiLower = (romaji || "").toLowerCase().trim();
        for (const syn of synonyms) {
            if (typeof syn !== "string") continue;
            const trimmed = syn.trim();
            if (!trimmed || trimmed.toLowerCase() === romajiLower) continue;
            const isAscii = /^[\x20-\x7E]+$/.test(trimmed);
            const hasEnglishWord = /\b(the|of|in|to|a|an|my|is|for|with|and|from|as|into|reincarnated|world|life|magic|hero|girl|boy|villainess|dungeon|academy|story|chronicles|tales|wedding)\b/i.test(trimmed);
            if (isAscii && hasEnglishWord) {
                return trimmed;
            }
        }
        return undefined;
    }

    async populate(year: number, season: Season, type: TitleType) {
        const q = query(year, season, Sorting.POPULARITY_DESC, type);
        const anilist = new Anilist();
        const response = await anilist.fetch(q);
        const results = response && response.data && response.data.Page ? response.data.Page.media : null;
        if (!Array.isArray(results)) {
            throw new Error("Unexpected Anilist response shape: missing data.Page.media");
        }

        const animeIds = results.map((a: any) => a.id).filter((id: any) => typeof id === "number");
        const anilistExtraMap = await this.fetchAnilistExtraMap(animeIds);

        if (!cachedFribbLookup) {
            cachedFribbLookup = {};
            cachedImdbToTmdb = {};
            try {
                const res = await (globalThis as any).fetch("https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-full.json");
                if (res && res.ok) {
                    const list = await res.json();
                    if (Array.isArray(list)) {
                        for (const item of list) {
                            if (item && typeof item.anilist_id === "number") {
                                cachedFribbLookup[item.anilist_id] = item;
                            }
                            const validTmdb = this.extractValidTmdbId(item && item.themoviedb_id);
                            if (item && typeof item.imdb_id === "string" && item.imdb_id.startsWith("tt") && validTmdb) {
                                cachedImdbToTmdb[item.imdb_id] = validTmdb;
                            }
                        }
                    }
                }
            } catch {
                // Fallback ke IdResolver
            }
        }

        const isArchiveFile = this.pathFile.includes("archive_anime_seasons");
        let addedCount = 0;

        for (const anime of results) {
            const fribbItem = cachedFribbLookup[anime.id];
            const extraInfo = anilistExtraMap[anime.id] || {};

            const tempResolver = new IdResolver(
                IdSource.ANILIST,
                anime.id,
                anime.title.english || anime.title.romaji,
                anime.seasonYear,
                type,
                Stremio.removeSeasonDetails
            );
            const kitsuResolved = fribbItem && fribbItem.kitsu_id ? `kitsu:${fribbItem.kitsu_id}` : (await tempResolver.resolveKitsu());
            let kitsuAttrs: any = null;
            if (kitsuResolved) {
                kitsuAttrs = await this.fetchKitsuInfo(kitsuResolved);
            }

            const kitsuEnglish = kitsuAttrs && kitsuAttrs.titles ? (kitsuAttrs.titles.en || kitsuAttrs.titles.en_us) : undefined;
            const synonymEnglish = this.pickEnglishFromSynonyms(extraInfo.synonyms, anime.title.romaji);
            const malId = extraInfo.idMal || (fribbItem && fribbItem.mal_id);

            let jikanData: any = null;
            if (!anime.title.english && !kitsuEnglish && typeof malId === "number") {
                jikanData = await this.fetchJikanInfo(malId);
            }
            const jikanEnglish = jikanData && typeof jikanData.title_english === "string" ? jikanData.title_english : undefined;

            const englishCandidate = anime.title.english || kitsuEnglish || jikanEnglish || synonymEnglish;
            const searchName = englishCandidate || anime.title.romaji;

            const fromAnilist = new IdResolver(IdSource.ANILIST, anime.id, searchName, anime.seasonYear, type, Stremio.removeSeasonDetails);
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

            if (!imdbId && englishCandidate) {
                const baseEnglish = englishCandidate.replace(/\s*(Season\s*\d+|2nd\s*Season|3rd\s*Season|Part\s*\d+)$/i, "").trim();
                imdbId = await this.searchCinemetaImdb(baseEnglish, anime.seasonYear || year, type);
                if (imdbId) {
                    cinemetaMeta = await this.fetchCinemetaInfo(imdbId, type);
                }
            }

            const directTmdb = this.extractValidTmdbId(fribbItem && fribbItem.themoviedb_id);
            const mappedTmdb = !directTmdb && imdbId && cachedImdbToTmdb ? this.extractValidTmdbId(cachedImdbToTmdb[imdbId]) : undefined;
            let resolvedTmdbNum: number | undefined = directTmdb || mappedTmdb;

            if (!resolvedTmdbNum) {
                resolvedTmdbNum = await this.resolveTmdbViaApi(
                    imdbId,
                    [englishCandidate || "", anime.title.romaji || ""],
                    anime.seasonYear || year,
                    type
                );
            }

            const tmdbId = resolvedTmdbNum ? `tmdb:${resolvedTmdbNum}` : undefined;
            const id = tmdbId || imdbId || kitsuResolved;
            if (!id) continue;

            const cinemetaEnglish = cinemetaMeta && typeof cinemetaMeta.name === "string" ? cinemetaMeta.name : undefined;
            const displayName = anime.title.english || cinemetaEnglish || kitsuEnglish || jikanEnglish || synonymEnglish || anime.title.romaji;

            const poster = anime.coverImage.extraLarge || anime.coverImage.large || anime.coverImage.medium;
            let background: string | undefined = undefined;

            if (imdbId) {
                const largeMetahubBg = `https://images.metahub.space/background/large/${imdbId}/img`;
                if (await this.isImageReachable(largeMetahubBg)) {
                    background = largeMetahubBg;
                }
            }

            if (!background && cinemetaMeta && typeof cinemetaMeta.background === "string") {
                const upgradedBg = cinemetaMeta.background.replace("/background/medium/", "/background/large/");
                if (await this.isImageReachable(upgradedBg)) {
                    background = upgradedBg;
                } else if (await this.isImageReachable(cinemetaMeta.background)) {
                    background = cinemetaMeta.background;
                }
            }

            if (!background && anime.bannerImage) {
                background = anime.bannerImage;
            }

            if (!background && kitsuAttrs && kitsuAttrs.coverImage) {
                background = kitsuAttrs.coverImage.original || kitsuAttrs.coverImage.large || undefined;
            }

            if (!background) {
                const anilistYt = extraInfo.trailer && extraInfo.trailer.site === "youtube" ? extraInfo.trailer.id : undefined;
                const kitsuYt = kitsuAttrs && kitsuAttrs.youtubeVideoId ? kitsuAttrs.youtubeVideoId : undefined;
                const jikanYt = jikanData && jikanData.trailer && jikanData.trailer.youtube_id ? jikanData.trailer.youtube_id : undefined;
                background = await this.resolveYoutubeBanner(anilistYt || kitsuYt || jikanYt);
            }

            if (!background && poster) {
                background = `https://wsrv.nl/?url=${encodeURIComponent(poster)}&w=1920&h=1080&fit=contain&bg=0b0d14`;
            }

            const logo = imdbId ? `https://images.metahub.space/logo/large/${imdbId}/img` : undefined;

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
            addedCount++;

            // Buat file Hybrid Meta (TMDB episodes + suntik season baru dari AniList) untuk katalog aktif
            if (!isArchiveFile && resolvedTmdbNum) {
                await this.buildAndSaveHybridMeta(
                    resolvedTmdbNum,
                    catalogMeta,
                    anime,
                    [anime.title.english || "", anime.title.romaji || "", displayName]
                );
            }
        }
        console.log(`[${season} ${year}] AniList: ${results.length}, Saved: ${addedCount}`);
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
        const minor = parts[1] || "41";
        const patch = Number.parseInt(parts[2] || "0") + 1;
        this.version = major + "." + minor + "." + patch;
    }

    private static formatSeasonLabel(season: Season): string {
        return season.charAt(0).toUpperCase() + season.slice(1).toLowerCase();
    }

    static getTwoSeasonTargets(today: Date): ActiveSeasonTarget[] {
        const year = today.getFullYear();
        const month = today.getMonth(); // 0 = Jan, 1 = Feb, ..., 11 = Des
        const isThirdMonthOfSeason = month % 3 === 2; // true di Mar (2), Jun (5), Sep (8), Des (11)

        let currentSeason: Season;
        let currentYear = year;
        let nextSeason: Season;
        let nextYear = year;
        let prevSeason: Season;
        let prevYear = year;

        if (month <= 2) {
            currentSeason = Season.WINTER;
            nextSeason = Season.SPRING;
            prevSeason = Season.FALL;
            prevYear = year - 1;
        } else if (month <= 5) {
            currentSeason = Season.SPRING;
            nextSeason = Season.SUMMER;
            prevSeason = Season.WINTER;
        } else if (month <= 8) {
            currentSeason = Season.SUMMER;
            nextSeason = Season.FALL;
            prevSeason = Season.SPRING;
        } else {
            currentSeason = Season.FALL;
            nextSeason = Season.WINTER;
            nextYear = year + 1;
            prevSeason = Season.SUMMER;
        }

        if (isThirdMonthOfSeason) {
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

        return [
            {
                id: "current_anime_season",
                season: currentSeason,
                year: currentYear,
                label: `Anime ${Manifest.formatSeasonLabel(currentSeason)} ${currentYear}`
            },
            {
                id: "next_anime_season",
                season: prevSeason,
                year: prevYear,
                label: `Anime ${Manifest.formatSeasonLabel(prevSeason)} ${prevYear}`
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
        this.resources = ["catalog", "meta"];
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
            resources: ["catalog", "meta"],
            types: ["series"],
            catalogs: this.catalogs,
            idPrefixes: ["tt", "tmdb:", "kitsu"],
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
            ["catalog", "meta"],
            ["series"],
            ["tt", "tmdb:", "kitsu"],
            obj.catalogs,
            obj ? obj.lastUpdatedAt : undefined
        );
    }
    static default(pathFile: string) : Manifest {
        return Manifest.fromObject(pathFile, {
            id: "animes-season-addon",
            version: "1.41.0",
            name: "Animes' season",
            description: "A catalog addon for the latest anime seasons",
            logo: "https://styles.redditmedia.com/t5_yo4xr/styles/communityIcon_rv2fpnvbmfra1.png",
            resources: ["catalog", "meta"],
            types: ["series"],
            catalogs: [],
            idPrefixes: ["tt", "tmdb:", "kitsu"]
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
