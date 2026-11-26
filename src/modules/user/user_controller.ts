import { Request, Response } from 'express';
import { UserService } from './user_service';
import { SuccessResponse } from '../../core/model/success';
import { SUCCESS_MESSAGES, SUCCESS_CODES } from '../../core/const/sucess_message';
import { UserApi } from './user_model';
import { Paginate } from '../../core/config/filter_order_adapter';
import { AppException } from '../../core/exception/app_exception';

/**
 * @description Controlador para manejar las peticiones HTTP relacionadas con usuarios y perfil propio (`/me`).
 */
export class UserController {
    private userService: UserService;

    constructor() {
        this.userService = new UserService();
    }

    /**
     * @description Obtiene el perfil del usuario autenticado (`GET /api/v1/users/me`).
     */
    public getMe = async (req: Request, res: Response): Promise<void> => {
        const userId = req.user?.sub;
        if (!userId) {
            throw new AppException('JWT_INVALID');
        }

        const profile = await this.userService.getMyProfile(userId);
        const response = new SuccessResponse(
            profile,
            SUCCESS_MESSAGES.USER_GET_SUCCESS,
            SUCCESS_CODES.OK
        );

        res.status(response.httpCode).json(response.body);
    };

    /**
     * @description Actualiza el perfil del usuario autenticado (`PATCH /api/v1/users/me`).
     */
    public updateMe = async (req: Request, res: Response): Promise<void> => {
        const userId = req.user?.sub;
        const sessionId = req.user?.sessionId;
        if (!userId || !sessionId) {
            throw new AppException('JWT_INVALID');
        }

        const updated = await this.userService.updateMyProfile(userId, sessionId, req.body);
        const response = new SuccessResponse(
            updated,
            SUCCESS_MESSAGES.USER_UPDATED,
            SUCCESS_CODES.OK
        );

        res.status(response.httpCode).json(response.body);
    };

    public create = async (req: Request, res: Response): Promise<void> => {
        await this.userService.create(req.body, req.file, req.headers.authorization?.split(' ')[1] || '');

        const response = new SuccessResponse(
            null,
            SUCCESS_MESSAGES.USER_CREATION_SUCCESS,
            SUCCESS_CODES.CREATED
        );
        res.status(response.httpCode).json(response.body);
    };

    public update = async (req: Request, res: Response): Promise<void> => {
        const accessToken = req.headers.authorization?.split(' ')[1] || '';
        
        const updatedUser = await this.userService.update(req.body, accessToken);

        const response = new SuccessResponse(
            updatedUser,
            SUCCESS_MESSAGES.USER_UPDATED,
            SUCCESS_CODES.OK
        );
        res.status(response.httpCode).json(response.body);
    };

    public getUserByUuid = async (req: Request, res: Response): Promise<void> => {
        const accessToken = req.headers.authorization?.split(' ')[1] || '';
        const uuid = req.params.uuid;
        if (typeof uuid !== 'string') {
            throw new AppException('INVALID_FORMAT');
        }
        const response: SuccessResponse<UserApi> = await this.userService.getUserById(uuid, accessToken);

        res.status(response.httpCode).json(response);
    };

    public deleteUser = async (req: Request, res: Response): Promise<void> => {
        const accessToken = req.headers.authorization?.split(' ')[1] || '';
        const uuid = req.params.uuid;
        if (typeof uuid !== 'string') {
            throw new AppException('INVALID_FORMAT');
        }

        const uuidDelete: string = await this.userService.deleteUser(uuid, accessToken);

        const response: SuccessResponse<string> = new SuccessResponse<string>(
            uuidDelete,
            SUCCESS_MESSAGES.USER_DELETED,
            SUCCESS_CODES.OK
        );
        res.status(response.httpCode).json(response.body);
    };

    public paginateUsers = async (req: Request, res: Response): Promise<void> => {
        const accessToken = req.headers.authorization?.split(' ')[1] || '';

        const paginate: Paginate = req.body;
        const response: SuccessResponse<UserApi[]> = await this.userService.paginateUsers(
            accessToken,
            paginate.page, 
            paginate.limit, 
            paginate.filterBy, 
            paginate.orderBy
        );
        res.status(response.httpCode).json(response);
    };
}
