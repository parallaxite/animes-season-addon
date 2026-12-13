import { monthToSeason } from "./query";
import { Manifest, Stremio } from "./stremio";
import { Patches } from "./patch";

async function main() {
    const today = new Date();
    const currentYear = today.getFullYear();

    const manifest = await Stremio.createManifestIfNotExists(".");
    manifest.syncCatalogStructure(today);

    const promises = [];
    const patchCtl = new Patches();
    patchCtl.loadCatalogManualFixPatches();

    const targets = Manifest.getTwoSeasonTargets(today);
    for (const target of targets) {
        console.log(`Generating catalog ${target.label} (${target.season} ${target.year})`);
        const catalog = await Stremio.createCatalogIfNotExists(`series/${target.id}.json`);
        await catalog.populate(target.year, target.season, "series");
        patchCtl.applyPatches(catalog, "series", target.season);
        promises.push(catalog.writeToFile());
    }

    if (currentYear > manifest.getLastUpdate().getFullYear()) {
        for (let year = Math.max(2001, manifest.getLastUpdate().getFullYear()); year < currentYear; year++) {
            console.log(`Generating archive catalog for year ${year} series`);
            const catalog = await Stremio.createCatalogIfNotExists(`series/archive_anime_seasons/genre=${year}.json`);
            for (const season of manifest.getSeasons()) {
                await catalog.populate(year, season, "series");
                patchCtl.applyPatches(catalog, "series", year.toString());
            }
            promises.push(catalog.writeToFile());
        }
    }

    if (currentYear > manifest.getLastUpdate().getFullYear() || manifest.getSeasons()[0] != monthToSeason(today.getMonth())) {
        console.log(`Updating manifest`);
        await manifest.update(today);
    } else {
        manifest.bumpPatchVersion();
        await manifest.writeToFile();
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
