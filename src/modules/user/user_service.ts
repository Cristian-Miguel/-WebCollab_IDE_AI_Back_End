import { BcryptManage } from '../../core/config/bcript_manage';
import { JwtManage, AccessTokenPayload } from '../../core/config/jwt_manage';
import { LoggerManage } from '../../core/config/logger';
import { AppException } from '../../core/exception/app_exception';
import { ROLES } from '../../core/const/roles';
import { UserRepository } from '../user/user_repository';
import { UserApi, UserDomain, toUserDomain, userToUserDomain, toUserApi } from '../user/user_model';
import { RoleRepository } from '../role/role_repository';
import { roleToRoleDomain } from '../role/role_model';
import { sendEmail } from '../../core/config/mail_sender';
import { uploadSingleImage } from '../../core/config/multer_manage';
import { PrismaClient, Role, ROLE_TYPE, User } from '@prisma/client';
import { DatabaseManage } from '../../core/config/database_manage';
import { SuccessResponse } from '../../core/model/success';
import { FilterOrderAdapter, Filter, Order } from '../../core/config/filter_order_adapter';
import { SUCCESS_CODES, SUCCESS_MESSAGES } from '../../core/const/sucess_message';
import { PASSWORD_REGEX } from '../auth/auth.validator';

export interface UpdateMyProfileInput {
    fullName?: string;
    birthDate?: string | Date;
    profileImageUrl?: string;
    currentPassword?: string;
    newPassword?: string;
    password?: string;
}

/**
 * @description Servicio que contiene la lógica de negocio para la gestión de usuarios y perfil propio.
 */
export class UserService {
    private userRepository: UserRepository;
    private roleRepository: RoleRepository;
    private prisma: PrismaClient;

    constructor() {
        this.userRepository = new UserRepository();
        this.roleRepository = new RoleRepository();
        this.prisma = DatabaseManage.getInstance();
    }

    /**
     * @description Obtiene el perfil del usuario autenticado (`GET /api/v1/users/me`).
     */
    public async getMyProfile(userId: string): Promise<UserApi> {
        const user = await this.userRepository.findUserById(userId);
        if (!user || user.isDeleted) {
            throw new AppException('USER_NOT_FOUND');
        }

        const userDomain = userToUserDomain(user, user.role);
        userDomain.role = roleToRoleDomain(user.role);
        userDomain.password = '';

        return toUserApi(userDomain, userDomain.role);
    }

    /**
     * @description Actualiza el perfil del usuario autenticado (`PATCH /api/v1/users/me`):
     * `fullName`, `birthDate`, `profileImageUrl` y cambio opcional de contraseña validada.
     */
    public async updateMyProfile(
        userId: string,
        sessionId: string,
        input: UpdateMyProfileInput
    ): Promise<{ user: UserApi; accessToken: string }> {
        const user = await this.userRepository.findUserById(userId);
        if (!user || user.isDeleted) {
            throw new AppException('USER_NOT_FOUND');
        }

        const dbUpdate: {
            fullName?: string;
            birthDate?: Date;
            profileImageUrl?: string;
            passwordHash?: string;
        } = {};

        if (typeof input.fullName === 'string') {
            const trimmedName = input.fullName.trim();
            if (trimmedName.length < 3 || trimmedName.length > 80) {
                throw new AppException(
                    'INVALID_FORMAT',
                    null,
                    'El nombre completo debe tener entre 3 y 80 caracteres.'
                );
            }
            dbUpdate.fullName = trimmedName;
        }

        if (input.birthDate !== undefined && input.birthDate !== null && String(input.birthDate).trim() !== '') {
            const parsedDate =
                input.birthDate instanceof Date ? input.birthDate : new Date(String(input.birthDate));
            if (Number.isNaN(parsedDate.getTime()) || parsedDate > new Date()) {
                throw new AppException(
                    'INVALID_FORMAT',
                    null,
                    'La fecha de nacimiento no es válida.'
                );
            }
            dbUpdate.birthDate = parsedDate;
        }

        if (typeof input.profileImageUrl === 'string') {
            dbUpdate.profileImageUrl = input.profileImageUrl.trim();
        }

        const candidateNewPassword =
            typeof input.newPassword === 'string' && input.newPassword.length > 0
                ? input.newPassword
                : typeof input.password === 'string' && input.password.length > 0
                ? input.password
                : undefined;

        if (candidateNewPassword) {
            if (candidateNewPassword.length < 8 || candidateNewPassword.length > 16) {
                throw new AppException('INVALID_PASSWORD_LENGTH');
            }
            if (!PASSWORD_REGEX.test(candidateNewPassword)) {
                throw new AppException('INVALID_PASSWORD_FORMAT');
            }

            if (typeof input.currentPassword === 'string' && input.currentPassword.length > 0) {
                const isCurrentValid = await BcryptManage.comparePassword(
                    input.currentPassword,
                    user.password
                );
                if (!isCurrentValid) {
                    throw new AppException(
                        'INVALID_CREDENTIALS',
                        null,
                        'La contraseña actual es incorrecta.'
                    );
                }
            }

            dbUpdate.passwordHash = await BcryptManage.hashPassword(candidateNewPassword);
        }

        const updatedUser = await this.userRepository.updateMyProfile(userId, dbUpdate);
        const userDomain = userToUserDomain(updatedUser, updatedUser.role);
        userDomain.role = roleToRoleDomain(updatedUser.role);
        userDomain.password = '';

        const userApi = toUserApi(userDomain, userDomain.role);
        const newAccessToken = JwtManage.generateAccessToken(
            updatedUser.id,
            updatedUser.email,
            updatedUser.profileImageUrl || '',
            updatedUser.role.name,
            sessionId
        );

        LoggerManage.info('User profile updated successfully.', { userId });

        return {
            user: userApi,
            accessToken: newAccessToken,
        };
    }

    /**
     * @description Actualización administrativa/general de usuario.
     */
    public async update(userData: UserApi, token: string): Promise<UserApi> {
        const { email } = userData;
        const user = await this.userRepository.findUserByEmail(email);
        const payload = JwtManage.verifyAccessToken(token) as AccessTokenPayload;

        if (!user || user.isDeleted) {
            throw new AppException('USER_NOT_FOUND');
        }
        
        if (user.isAccountLocked && user.lockUntil && user.lockUntil > new Date()) {
            throw new AppException('ACCOUNT_LOCKED'); 
        }

        if (user.id !== payload.sub && payload.role !== ROLE_TYPE.ADMINISTRATOR) {
            throw new AppException('FORBIDDEN_RESOURCE');
        }

        const result = await this.prisma.$transaction(async (tx) => {
            let userDomain: UserDomain = toUserDomain(userData);
            userDomain.id = user.id;

            const userDB: User = await this.userRepository.updateUser(userDomain, tx);
            const roleDB: Role = await this.roleRepository.getRoleByName(userDomain.role.name) as Role;

            userDomain = userToUserDomain(userDB, roleDB);
            userDomain.roleId = roleDB.id;
            userDomain.role = roleToRoleDomain(roleDB);
            userDomain.password = '';

            return toUserApi(userDomain, userDomain.role);
        });

        LoggerManage.info('User updated successfully.', { email });

        return result;
    }

    /**
     * @description Lógica de creación administrativa de usuario.
     */
    public async create(userData: UserApi, profileImageFile: Express.Multer.File | undefined, token: string): Promise<void> {
        const { password, ...rest } = userData;
        const payload = JwtManage.verifyAccessToken(token) as AccessTokenPayload;

        let profileImageUrl: string | undefined;
        if (profileImageFile) {
            profileImageUrl = await uploadSingleImage(profileImageFile.fieldname);
        }

        if (payload.role !== ROLE_TYPE.ADMINISTRATOR && payload.role !== ROLE_TYPE.SUPPORT) {
            throw new AppException('FORBIDDEN_RESOURCE');
        }

        if (payload.role == ROLE_TYPE.SUPPORT && userData.role.name.toUpperCase() == ROLE_TYPE.ADMINISTRATOR) {
            throw new AppException('FORBIDDEN_RESOURCE');
        }

        if (!password) {
            throw new AppException('PASSWORD_REQUIRED', null, 'La contraseña es obligatoria para el registro.');
        }

        const passwordHash = await BcryptManage.hashPassword(password!);
        const userDomain: UserDomain = toUserDomain({ ...rest, password: passwordHash });
        
        const result: UserApi = await this.prisma.$transaction(async (tx) => {
            const defaultRole = await this.roleRepository.getRoleByName(userDomain.role.name);
            if (!defaultRole) {
                throw new AppException('FORBIDDEN_ROLE_ACCESS');
            }

            userDomain.roleId = defaultRole.id;
            userDomain.profileImageUrl = profileImageUrl || '';

            const role: Role = await this.roleRepository.getRoleByName(userDomain.role.name) as Role;
            userDomain.roleId = defaultRole.id;
            const user: User = await this.userRepository.createUser(userDomain, tx);
            
            userDomain.role = roleToRoleDomain(role);
            userDomain.id = user.id;
            userDomain.password = '';
            
            return toUserApi(userDomain, userDomain.role);
        });

        const validationToken = JwtManage.generateEmailValidationToken(
            result.id!,
            result.email
        );

        await sendEmail({
            to: result.email,
            subject: 'Valida tu cuenta para empezar a usar la aplicación',
            html: `Por favor, haz clic en este enlace para validar tu cuenta: <a href="http://app.com/validate?token=${validationToken}">Validar Cuenta</a>.`,
        });
        
        LoggerManage.info('User registered and validation email sent.', { email: result.email, userId: result.id });
    }
    
    /**
     * @description Obtener al usuario por medio de su UUID
     */
    public async getUserById(userId: string, token: string): Promise<SuccessResponse<UserApi>> {
        const user = await this.userRepository.findUserById(userId);
        const payload = JwtManage.verifyAccessToken(token) as AccessTokenPayload;

        if (!user || user.isDeleted) {
            throw new AppException('USER_NOT_FOUND');
        }

        if (payload.sub !== user.id && payload.role !== ROLES.ADMIN && payload.role !== ROLES.SUPPORT) {
            throw new AppException('FORBIDDEN_RESOURCE');
        }

        const role = user.role;
        const userDomain = userToUserDomain(user, role);
        userDomain.role = roleToRoleDomain(role);
        userDomain.password = '';
        return new SuccessResponse<UserApi>(
            toUserApi(userDomain, userDomain.role),
            {
                code: SUCCESS_MESSAGES.USER_GET_SUCCESS.code,
                message: SUCCESS_MESSAGES.USER_GET_SUCCESS.message,
            },
            SUCCESS_CODES.OK,
        );
    }

    public async deleteUser(userId: string, token: string): Promise<string> {
        const user = await this.userRepository.findUserById(userId);
        const payload = JwtManage.verifyAccessToken(token) as AccessTokenPayload;

        if (!user || user.isDeleted) {
            throw new AppException('USER_NOT_FOUND');
        }

        if (payload.sub !== user.id && payload.role !== ROLES.ADMIN) {
            throw new AppException('FORBIDDEN_RESOURCE');
        }

        const uuid: string = await this.prisma.$transaction(async (tx) => {
            const uuidDelete = await this.userRepository.deleteUser(userId, tx);
            await tx.sesionUsuario.updateMany({
                where: { userId, isValid: true },
                data: { isValid: false },
            });
            return uuidDelete;
        });
        
        LoggerManage.info('User deleted successfully.', { userId });
        return uuid;
    }

    public async paginateUsers(token: string, page: number, limit: number, filterBy?: Filter[], orderBy?: Order): Promise<SuccessResponse<UserApi[]>> {
        const payload = JwtManage.verifyAccessToken(token) as AccessTokenPayload;

        if (payload.role === ROLES.CUSTOMER) {
            throw new AppException('FORBIDDEN_RESOURCE');
        }

        const validFieldsToFilterOrder: string[] = [
            'id',
            'email',
            'fullName',
            'birthDate',
            'isEmailVerified', 
            'isAccountLocked', 
            'loginAttempts', 
            'lockUntil', 
            'lastLogin', 
            'lastLogout',
            'isDeleted', 
            'registeredAt',
            'updatedAt',    
            'role.name',
        ] as const;

        let filter, order;
        if(filterBy) {
            filter = FilterOrderAdapter.buildFilter(filterBy, validFieldsToFilterOrder);
        }

        if(orderBy) {
           order = FilterOrderAdapter.buildOrderBy(orderBy, validFieldsToFilterOrder);
        }

        const [data, total] = await this.userRepository.paginateUsers(page, limit, filter, order);
        const usersApi: UserApi[] = [];

        for (const user of data) {
            const role = user.role || (await this.roleRepository.getRoleByName(user.roleId));
            if (role) {
                const userDomain = userToUserDomain(user, role);
                userDomain.role = roleToRoleDomain(role);
                userDomain.password = '';
                usersApi.push(toUserApi(userDomain, userDomain.role));
            }
        }

        return new SuccessResponse<UserApi[]>(
            usersApi,
            {
                code: SUCCESS_MESSAGES.USER_PAGINATE_SUCCESS.code,
                message: SUCCESS_MESSAGES.USER_PAGINATE_SUCCESS.message,
            },
            SUCCESS_CODES.OK,
            {
                rows: limit,
                page: page,
                total_data: total
            },
        );
    }
}
