import { Season, monthToSeason } from "./query";
import { Stremio } from "./stremio";
import { TitleType } from 'name-to-imdb';
import { Patches } from "./patch";
import * as fs from "fs";

async function main() {
    const today = new Date();
    const isDecember = today.getMonth() === 11;
    const currentYear = isDecember ? today.getFullYear() + 1 : today.getFullYear();
    const effectiveDate = isDecember ? new Date(currentYear, 0, 1) : today;

    const manifest = await Stremio.createManifestIfNotExists(".");
    const promises = [];
    const patchCtl = new Patches();
    patchCtl.loadCatalogManualFixPatches();
    for (const titleType of ["series", "movie"] as TitleType[]) {
        const defaultCatalog = await Stremio.createCatalogIfNotExists(`${titleType}/latest_anime_seasons.json`);
        for (const season of manifest.getSeasons()) {
            console.log(`Generating catalog for season ${season} ${titleType}`);
            const catalog = await Stremio.createCatalogIfNotExists(`${titleType}/latest_anime_seasons/genre=${season}.json`);
            await catalog.populate(currentYear, season, titleType);
            patchCtl.applyPatches(catalog, titleType, season);
            promises.push(catalog.writeToFile());
            if (season === monthToSeason(effectiveDate.getMonth())) {
                catalog.getMetas().forEach(meta => defaultCatalog.addMeta(meta));
                promises.push(defaultCatalog.writeToFile());
            }
        }
        if (currentYear > manifest.getLastUpdate().getFullYear()) {
            for (let year = Math.max(2001, manifest.getLastUpdate().getFullYear()); year < currentYear; year++) {
                console.log(`Generating catalog for year ${year} ${titleType}`);
                const catalog = await Stremio.createCatalogIfNotExists(`${titleType}/archive_anime_seasons/genre=${year}.json`);
                for (const season of manifest.getSeasons()) {
                    await catalog.populate(year, season, titleType);
                    patchCtl.applyPatches(catalog, titleType, year.toString());
                }
                promises.push(catalog.writeToFile());
            }
        } else if (!fs.existsSync("./meta/series/tt22297684.json")) {
            for (let year = 2023; year < currentYear; year++) {
                console.log(`Backfilling meta thumbnails for year ${year} ${titleType}`);
                const tempCatalog = await Stremio.createCatalogIfNotExists(`${titleType}/archive_anime_seasons/genre=${year}.json`);
                for (const season of manifest.getSeasons()) {
                    await tempCatalog.populate(year, season, titleType);
                }
            }
        }
    }
    if (currentYear > manifest.getLastUpdate().getFullYear() || manifest.getSeasons()[0] != monthToSeason(effectiveDate.getMonth())) {
        console.log(`Updating manifest`);
        await manifest.update(effectiveDate);
    }
    await Promise.all(promises);
}

(async () => {
    try {
        await main();
    } catch (error) {
        console.error("Fatal error while generating catalogs — aborting without writing partial/empty data:", error);
        process.exitCode = 1;
    }
})();
