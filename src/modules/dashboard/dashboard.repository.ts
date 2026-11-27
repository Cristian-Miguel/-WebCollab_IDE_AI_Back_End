import { EstadoSesion, PrismaClient } from '@prisma/client';
import { prisma } from '../../core/config/database_manage';

export interface RecentActivityItem {
    id: string;
    sesionId: string;
    sesionNombre: string;
    usuarioNombre: string;
    detalleCambio: string;
    createdAt: Date;
}

export interface UserSessionSummary {
    id: string;
    nombre: string;
    descripcion: string | null;
    estado: EstadoSesion;
    rol: string;
    createdAt: Date;
    updatedAt: Date;
    activeParticipantsCount: number;
}

export class DashboardRepository {
    private db: PrismaClient;

    constructor(dbClient: PrismaClient = prisma) {
        this.db = dbClient;
    }

    public async countSessionsByStatus(): Promise<{
        activas: number;
        archivadas: number;
        cerradas: number;
        total: number;
    }> {
        const grouped = await this.db.sesionColaborativa.groupBy({
            by: ['estado'],
            _count: { _all: true },
        });

        let activas = 0;
        let archivadas = 0;
        let cerradas = 0;

        for (const row of grouped) {
            if (row.estado === EstadoSesion.ACTIVA) activas = row._count._all;
            else if (row.estado === EstadoSesion.ARCHIVADA) archivadas = row._count._all;
            else if (row.estado === EstadoSesion.CERRADA) cerradas = row._count._all;
        }

        return {
            activas,
            archivadas,
            cerradas,
            total: activas + archivadas + cerradas,
        };
    }

    /**
     * Obtiene únicamente las sesiones activas donde el usuario sea propietario
     * O tenga un registro existente en ParticipanteSesion.
     */
    public async getUserSessions(userId: string): Promise<{
        totalOwned: number;
        totalParticipating: number;
        sessions: UserSessionSummary[];
    }> {
        const [totalOwned, userSessions] = await Promise.all([
            this.db.sesionColaborativa.count({
                where: {
                    propietarioId: userId,
                    estado: EstadoSesion.ACTIVA,
                },
            }),
            this.db.sesionColaborativa.findMany({
                where: {
                    estado: EstadoSesion.ACTIVA,
                    OR: [
                        { propietarioId: userId },
                        {
                            participantes: {
                                some: {
                                    usuarioId: userId,
                                },
                            },
                        },
                    ],
                },
                include: {
                    participantes: {
                        where: { usuarioId: userId },
                        select: { rol: true },
                    },
                    _count: {
                        select: {
                            participantes: {
                                where: { activo: true },
                            },
                        },
                    },
                },
                orderBy: { updatedAt: 'desc' },
            }),
        ]);

        const sessions: UserSessionSummary[] = userSessions.slice(0, 10).map((s) => ({
            id: s.id,
            nombre: s.nombre,
            descripcion: s.descripcion,
            estado: s.estado,
            rol: s.propietarioId === userId ? 'PROPIETARIO' : s.participantes[0]?.rol || 'COLABORADOR',
            createdAt: s.createdAt,
            updatedAt: s.updatedAt,
            activeParticipantsCount: s._count.participantes,
        }));

        return {
            totalOwned,
            totalParticipating: userSessions.length,
            sessions,
        };
    }

    public async countAISuggestions(userId: string): Promise<{
        totalGlobal: number;
        totalUser: number;
    }> {
        const [totalGlobal, totalUser] = await Promise.all([
            this.db.sugerenciaIA.count(),
            this.db.sugerenciaIA.count({
                where: { usuarioId: userId },
            }),
        ]);

        return { totalGlobal, totalUser };
    }

    public async getRecentActivity(limit = 8): Promise<RecentActivityItem[]> {
        const changes = await this.db.historialCambios.findMany({
            take: limit,
            orderBy: { createdAt: 'desc' },
            include: {
                sesion: {
                    select: {
                        id: true,
                        nombre: true,
                    },
                },
                usuario: {
                    select: {
                        fullName: true,
                    },
                },
            },
        });

        return changes.map((c) => ({
            id: c.id,
            sesionId: c.sesionId,
            sesionNombre: c.sesion.nombre,
            usuarioNombre: c.usuario.fullName,
            detalleCambio: c.detalleCambio,
            createdAt: c.createdAt,
        }));
    }

    public async getProjectFilesCharLengthDistribution(): Promise<{
        javascriptChars: number;
        htmlChars: number;
        cssChars: number;
    }> {
        const files = await this.db.archivoProyecto.findMany({
            select: {
                html: true,
                css: true,
                javascript: true,
            },
        });

        let javascriptChars = 0;
        let htmlChars = 0;
        let cssChars = 0;

        for (const file of files) {
            javascriptChars += file.javascript?.length || 0;
            htmlChars += file.html?.length || 0;
            cssChars += file.css?.length || 0;
        }

        return { javascriptChars, htmlChars, cssChars };
    }

    public async getWeeklyTimestamps(sinceDate: Date): Promise<{
        sessionDates: Date[];
        changeDates: Date[];
    }> {
        const [sessions, changes] = await Promise.all([
            this.db.sesionColaborativa.findMany({
                where: { createdAt: { gte: sinceDate } },
                select: { createdAt: true },
            }),
            this.db.historialCambios.findMany({
                where: { createdAt: { gte: sinceDate } },
                select: { createdAt: true },
            }),
        ]);

        return {
            sessionDates: sessions.map((s) => s.createdAt),
            changeDates: changes.map((c) => c.createdAt),
        };
    }
}
