import { PrismaClient, User, Role, ROLE_TYPE, Prisma } from '@prisma/client';
import { DatabaseManage } from '../../core/config/database_manage';
import { DBException } from '../../core/exception/db_exception';
import { UserDomain } from './user_model';

export interface UpdateMyProfileDbInput {
    fullName?: string;
    birthDate?: Date;
    profileImageUrl?: string;
    passwordHash?: string;
}

/**
 * @description Repositorio centralizado para operaciones de base de datos del modelo User.
 * Encapsula la interacción directa con Prisma, traduciendo errores a DBException.
 */
export class UserRepository {
    private prisma: PrismaClient;

    constructor() {
        this.prisma = DatabaseManage.getInstance();
    }

    /**
     * @description Busca un usuario por su correo electrónico, incluyendo su rol.
     */
    public async findUserByEmail(email: string): Promise<(User & { role: Role }) | null> {
        try {
            const user = await this.prisma.user.findUnique({
                where: { email },
                include: { role: true }
            });
            return user;
        } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError) {
                throw new DBException(error, `Error buscando usuario por email: ${email}`);
            }
            throw error;
        }
    }

    /**
     * @description Busca un usuario por su UUID, incluyendo su rol.
     */
    public async findUserById(userId: string): Promise<(User & { role: Role }) | null> {
        try {
            const user = await this.prisma.user.findUnique({
                where: { id: userId },
                include: { role: true } 
            });
            return user;
        } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError) {
                throw new DBException(error, `Error buscando usuario por ID: ${userId}`);
            }
            throw error;
        }
    }

    /**
     * @description Busca un rol por su nombre.
     */
    public async findRoleByName(name: string): Promise<Role | null> {
        try {
            let role: ROLE_TYPE = ROLE_TYPE.CUSTOMER;
            if (name.toUpperCase() === 'ADMINISTRATOR') {
                role = ROLE_TYPE.ADMINISTRATOR;
            } else if (name.toUpperCase() === 'SUPPORT') {
                role = ROLE_TYPE.SUPPORT;
            } else {
                role = ROLE_TYPE.CUSTOMER;
            }
            return await this.prisma.role.findUnique({
                where: { name: role },
            });
        } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError) {
                throw new DBException(error, `Error buscando rol: ${name}`);
            }
            throw error;
        }
    }

    /**
     * @description Crea un nuevo usuario.
     */
    public async createUser(userDomain: UserDomain, tx: Prisma.TransactionClient): Promise<User> {
        try {
            const result: User = await tx.user.create({
                data: {
                    email: userDomain.email,
                    password: userDomain.password,
                    fullName: userDomain.fullName,
                    birthDate: userDomain.birthDate,
                    profileImageUrl: userDomain.profileImageUrl,
                    isEmailVerified: false,
                    isAccountLocked: false,
                    loginAttempts: 0,
                    lockUntil: null,
                    lastLogin: null,
                    lastLogout: null,
                    isDeleted: false,
                    roleId: userDomain.roleId,
                },
            });

            return result;
        } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError) {
                throw new DBException(error, `Error al crear el usuario: ${userDomain.email}`);
            } else if (error instanceof Prisma.PrismaClientValidationError) {
                throw new DBException(error, `Error al validar los datos: ${userDomain.email}`);
            } else if (
                error instanceof Prisma.PrismaClientInitializationError ||
                error instanceof Prisma.PrismaClientRustPanicError ||
                error instanceof Prisma.PrismaClientUnknownRequestError
            ) {
                throw new DBException(error, `Error desconocido al crear un: ${userDomain.email}`);
            }
            throw error;
        }
    }

    public async updateUser(userData: UserDomain, tx: Prisma.TransactionClient): Promise<User> {
        try {
            let roleChange: ROLE_TYPE = ROLE_TYPE.CUSTOMER;
            if (userData.role.name.toUpperCase() === 'ADMINISTRATOR') {
                roleChange = ROLE_TYPE.ADMINISTRATOR;
            } else if (userData.role.name.toUpperCase() === 'SUPPORT') {
                roleChange = ROLE_TYPE.SUPPORT;
            } else {
                roleChange = ROLE_TYPE.CUSTOMER;
            }

            const rolId = await tx.role.findUnique({
                where: { name: roleChange },
                select: { id: true }
            });

            const user = await tx.user.update({
                where: { id: userData.id! },
                data: {
                    birthDate: userData.birthDate,
                    email: userData.email,
                    fullName: userData.fullName,
                    roleId: rolId!.id,
                },
                include: { role: true }
            });

            return user;
        } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError) {
                throw new DBException(error, `Error al actualizar el usuario: ${userData.email}`);
            }
            throw error;
        }
    }

    /**
     * @description Actualiza el perfil propio del usuario autenticado (`PATCH /api/v1/users/me`).
     */
    public async updateMyProfile(
        userId: string,
        data: UpdateMyProfileDbInput,
        tx?: Prisma.TransactionClient
    ): Promise<User & { role: Role }> {
        const client = tx ?? this.prisma;
        try {
            const updatePayload: Prisma.UserUpdateInput = {};
            if (typeof data.fullName === 'string') {
                updatePayload.fullName = data.fullName;
            }
            if (data.birthDate instanceof Date) {
                updatePayload.birthDate = data.birthDate;
            }
            if (typeof data.profileImageUrl === 'string') {
                updatePayload.profileImageUrl = data.profileImageUrl;
            }
            if (typeof data.passwordHash === 'string' && data.passwordHash.length > 0) {
                updatePayload.password = data.passwordHash;
                updatePayload.loginAttempts = 0;
                updatePayload.isAccountLocked = false;
                updatePayload.lockUntil = null;
            }

            return await client.user.update({
                where: { id: userId },
                data: updatePayload,
                include: { role: true },
            });
        } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError) {
                throw new DBException(error, `Error actualizando el perfil del usuario: ${userId}`);
            }
            throw error;
        }
    }

    /**
     * @description Actualiza la hora del último login y resetea los intentos fallidos a cero.
     */
    public async updateLastLoginAndResetAttempts(userId: string): Promise<void> {
        try {
            await this.prisma.user.update({
                where: { id: userId },
                data: {
                    lastLogin: new Date(),
                    loginAttempts: 0, 
                    isAccountLocked: false,
                    lockUntil: null,
                },
            });
        } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError) {
                throw new DBException(error, `Error actualizando el último login del usuario: ${userId}`);
            }
            throw error;
        }
    }

    /**
     * @description Actualiza los intentos de login, la hora del último intento, y el estado de bloqueo.
     */
    public async updateLoginAttempts(userId: string, attempts: number, lockUntil: Date | null): Promise<void> {
        try {
            await this.prisma.user.update({
                where: { id: userId },
                data: {
                    loginAttempts: attempts,
                    lastLogin: new Date(),
                    isAccountLocked: !!lockUntil,
                    lockUntil: lockUntil,
                },
            });
        } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError) {
                throw new DBException(error, `Error actualizando intentos de login para: ${userId}`);
            }
            throw error;
        }
    }
    
    /**
     * @description Registra la hora de la última salida de sesión (logout).
     */
    public async updateLastLogout(userId: string, tx: Prisma.TransactionClient): Promise<void> {
        try {
            await tx.user.update({
                where: { id: userId },
                data: {
                    lastLogout: new Date(),
                },
            });
        } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError) {
                throw new DBException(error, `Error registrando la salida de sesión para: ${userId}`);
            }
            throw error;
        }
    }

    /**
     * @description Cambia la contraseña de un usuario.
     */
    public async changePassword(userId: string, newPasswordHash: string, tx: Prisma.TransactionClient): Promise<void> {
        try {
            await tx.user.update({
                where: { id: userId },
                data: {
                    password: newPasswordHash,
                    loginAttempts: 0, 
                    isAccountLocked: false,
                    lockUntil: null,
                },
            });
        } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError) {
                throw new DBException(error, `Error al cambiar la contraseña del usuario: ${userId}`);
            }
            throw error;
        }
    }

    /**
     * @description Marca el correo del usuario como validado.
     */
    public async validateEmail(userId: string, tx: Prisma.TransactionClient): Promise<void> {
        try {
            await tx.user.update({
                where: { id: userId },
                data: {
                    isEmailVerified: true,
                },
            });
        } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError) {
                throw new DBException(error, `Error al validar el correo del usuario: ${userId}`);
            }
            throw error;
        }
    }

    public async paginateUsers(
        skip: number,
        take: number,
        filter?: any,
        order?: any,
    ): Promise<any[]> {
        try {
            const [ data, total ] = await Promise.all([
                this.prisma.user.findMany({
                    skip,
                    take,
                    orderBy: order ? order : undefined,
                    where: filter ? filter : undefined,
                    include: { role: true },
                }),
                this.prisma.user.count({ where: filter })
            ]);
            return [data, total];
        } catch(error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError) {
                throw new DBException(error, `Error al paginar usuarios.`);
            }
            throw error;
        }
    }

    /**
     * @description Borrado lógico del usuario anonimizando sus campos principales.
     */
    public async deleteUser(userId: string, tx: Prisma.TransactionClient): Promise<string> {
        try {
            await tx.user.update({
                where: { id: userId },
                data: {
                    fullName: 'Deleted User',
                    email: `deleted_${userId}@deleted.local`,
                    password: 'Deleted',
                    birthDate: new Date('1900-01-01T00:00:00.000Z'),
                    isAccountLocked: true,
                    isDeleted: true,
                }
            });
            return userId;
        } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError) {
                throw new DBException(error, `Error al eliminar usuario.`);
            }
            throw error; 
        }
    }
}
