import {
    DashboardRepository,
    RecentActivityItem,
    UserSessionSummary,
} from './dashboard.repository';

export interface WeeklyActivityPoint {
    day: string;
    date: string;
    sessions: number;
    commits: number;
}

export interface LanguageDistributionSlice {
    label: string;
    percentage: number;
    characters: number;
    color: string;
}

export interface DashboardStatsResponseDto {
    sessionsSummary: {
        activas: number;
        archivadas: number;
        cerradas: number;
        total: number;
    };
    userSessions: {
        totalOwned: number;
        totalParticipating: number;
        items: UserSessionSummary[];
    };
    aiSuggestions: {
        totalGlobal: number;
        totalUser: number;
    };
    recentActivity: RecentActivityItem[];
    weeklyActivitySeries: WeeklyActivityPoint[];
    languageDistributionSeries: LanguageDistributionSlice[];
}

const DAY_LABELS = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];

export class DashboardService {
    private repository: DashboardRepository;

    constructor(repository: DashboardRepository = new DashboardRepository()) {
        this.repository = repository;
    }

    public async getDashboardStats(userId: string): Promise<DashboardStatsResponseDto> {
        const now = new Date();
        const sevenDaysAgo = new Date(now);
        sevenDaysAgo.setHours(0, 0, 0, 0);
        sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 6);

        const [
            sessionsSummary,
            userSessionsData,
            aiSuggestions,
            recentActivity,
            charDistribution,
            weeklyTimestamps,
        ] = await Promise.all([
            this.repository.countSessionsByStatus(),
            this.repository.getUserSessions(userId),
            this.repository.countAISuggestions(userId),
            this.repository.getRecentActivity(8),
            this.repository.getProjectFilesCharLengthDistribution(),
            this.repository.getWeeklyTimestamps(sevenDaysAgo),
        ]);

        const weeklyActivitySeries = this.buildWeeklySeries(
            sevenDaysAgo,
            weeklyTimestamps.sessionDates,
            weeklyTimestamps.changeDates
        );

        const languageDistributionSeries = this.buildLanguageDistribution(charDistribution);

        return {
            sessionsSummary,
            userSessions: {
                totalOwned: userSessionsData.totalOwned,
                totalParticipating: userSessionsData.totalParticipating,
                items: userSessionsData.sessions,
            },
            aiSuggestions,
            recentActivity,
            weeklyActivitySeries,
            languageDistributionSeries,
        };
    }

    private buildWeeklySeries(
        startDate: Date,
        sessionDates: Date[],
        changeDates: Date[]
    ): WeeklyActivityPoint[] {
        const buckets: Map<string, WeeklyActivityPoint> = new Map();

        for (let i = 0; i < 7; i++) {
            const d = new Date(startDate);
            d.setDate(startDate.getDate() + i);
            const key = d.toISOString().slice(0, 10);
            buckets.set(key, {
                day: DAY_LABELS[d.getDay()],
                date: key,
                sessions: 0,
                commits: 0,
            });
        }

        for (const dt of sessionDates) {
            const key = dt.toISOString().slice(0, 10);
            const bucket = buckets.get(key);
            if (bucket) {
                bucket.sessions += 1;
            }
        }

        for (const dt of changeDates) {
            const key = dt.toISOString().slice(0, 10);
            const bucket = buckets.get(key);
            if (bucket) {
                bucket.commits += 1;
            }
        }

        return Array.from(buckets.values());
    }

    private buildLanguageDistribution(chars: {
        javascriptChars: number;
        htmlChars: number;
        cssChars: number;
    }): LanguageDistributionSlice[] {
        const total = chars.javascriptChars + chars.htmlChars + chars.cssChars;

        if (total === 0) {
            return [
                { label: 'JavaScript (ES6+)', percentage: 0, characters: 0, color: '#5b56dd' },
                { label: 'HTML5 Semántico', percentage: 0, characters: 0, color: '#26b59c' },
                { label: 'CSS3 / Flexbox', percentage: 0, characters: 0, color: '#f59e0b' },
            ];
        }

        const jsPct = Math.round((chars.javascriptChars / total) * 100);
        const htmlPct = Math.round((chars.htmlChars / total) * 100);
        const cssPct = Math.max(0, 100 - jsPct - htmlPct);

        return [
            {
                label: 'JavaScript (ES6+)',
                percentage: jsPct,
                characters: chars.javascriptChars,
                color: '#5b56dd',
            },
            {
                label: 'HTML5 Semántico',
                percentage: htmlPct,
                characters: chars.htmlChars,
                color: '#26b59c',
            },
            {
                label: 'CSS3 / Flexbox',
                percentage: cssPct,
                characters: chars.cssChars,
                color: '#f59e0b',
            },
        ];
    }
}
