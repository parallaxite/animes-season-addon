    static getTwoSeasonTargets(today: Date): ActiveSeasonTarget[] {
        const year = today.getFullYear();
        const month = today.getMonth(); // 0 = Jan, ..., 11 = Des

        let currentSeason: Season;
        let currentYear = year;
        let nextSeason: Season;
        let nextYear = year;

        if (month <= 2) {
            // Jan - Mar
            currentSeason = Season.WINTER;
            nextSeason = Season.SPRING;
        } else if (month <= 5) {
            // Apr - Jun
            currentSeason = Season.SPRING;
            nextSeason = Season.SUMMER;
        } else if (month <= 8) {
            // Jul - Sep
            currentSeason = Season.SUMMER;
            nextSeason = Season.FALL;
        } else {
            // Okt - Des (tayang sekarang: Fall tahun ini, berikutnya: Winter tahun depan)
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
