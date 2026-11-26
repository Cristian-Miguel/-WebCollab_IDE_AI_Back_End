import { NextFunction, Request, Response, CookieOptions } from 'express';
import { AuthService } from './auth_service';
import { SuccessResponse } from '../../core/model/success';
import { SUCCESS_MESSAGES, SUCCESS_CODES } from '../../core/const/sucess_message';
import { AuthLoginBody, AuthResponse } from './auth_model';
import { AppException } from '../../core/exception/app_exception';
import { JwtManage } from '../../core/config/jwt_manage';

/**
 * @description Controlador para manejar las peticiones HTTP relacionadas con la autenticación.
 * Llama a la lógica de negocio en AuthService y maneja la respuesta HTTP.
 */
export class AuthController {
    private authService: AuthService;

    // Opciones base compartidas para crear y limpiar la cookie httpOnly de refreshToken
    private readonly BASE_COOKIE_OPTIONS: CookieOptions = {
        httpOnly: true, // CRITICO: Impide acceso desde JS del cliente
        secure: process.env.NODE_ENV === 'production', // Solo HTTPS en producción
        sameSite: 'strict', // Protección contra CSRF
        path: '/', // Path explícito para coincidencia exacta al limpiar la cookie
    };

    // Configuración de la Cookie para el Refresh Token con expiración
    private readonly COOKIE_OPTIONS: CookieOptions = {
        ...this.BASE_COOKIE_OPTIONS,
        maxAge: 30 * 24 * 60 * 60 * 1000, // 30 días en milisegundos (coincide con JWT_REFRESH_EXPIRATION)
    };

    constructor() {
        this.authService = new AuthService();
    }

    /**
     * @description Maneja la solicitud de inicio de sesión.
     */
    public login = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        const credentials: AuthLoginBody = req.body;
        
        const loginData = await this.authService.login(credentials, {
            ip: req.ip,
            userAgent: req.get('user-agent'),
        });

        res.cookie('refreshToken', loginData.refreshToken, this.COOKIE_OPTIONS);
        
        const response = new SuccessResponse(
            { accessToken: loginData.accessToken }, 
            SUCCESS_MESSAGES.LOGIN_SUCCESS, 
            SUCCESS_CODES.OK
        );
        
        res.status(response.httpCode).json(response.body);
    };

    /**
     * @description Maneja la solicitud de registro de usuarios.
     * Nota: Utiliza `req.file` de Multer, que debe ser adjuntado por un middleware anterior en la ruta.
     */
    public register = async (req: Request, res: Response): Promise<void> => {
        const auth: AuthResponse = await this.authService.register(req.body, req.file, {
            ip: req.ip,
            userAgent: req.get('user-agent'),
        });

        res.cookie('refreshToken', auth.refreshToken, this.COOKIE_OPTIONS);

        const response = new SuccessResponse(
            { accessToken: auth.accessToken },
            SUCCESS_MESSAGES.REGISTRATION_SUCCESS,
            SUCCESS_CODES.CREATED
        );

        res.status(response.httpCode).json(response.body);
    };
    
    /**
     * @description Obtiene un nuevo Access Token usando un Refresh Token.
     */
    public refreshToken = async (req: Request, res: Response): Promise<void> => {
        const refreshToken = req.cookies.refreshToken;

        if (!refreshToken) {
            throw new AppException('TOKEN_REQUIRED');
        }
        
        const newTokens = await this.authService.refreshAccessToken(refreshToken, {
            ip: req.ip,
            userAgent: req.get('user-agent'),
        });

        res.cookie('refreshToken', newTokens.refreshToken, this.COOKIE_OPTIONS);

        const responseData = { accessToken: newTokens.accessToken };

        const response = new SuccessResponse(
            responseData, 
            SUCCESS_MESSAGES.OPERATION_SUCCESSFUL, 
            SUCCESS_CODES.OK
        );
        
        res.status(response.httpCode).json(response.body);
    };

    /**
     * @description Cierra la sesión del usuario, marca `SesionUsuario.isValid = false`, actualiza `lastLogout`
     * en PostgreSQL, agrega el `jti` del Access Token a Redis dentro de un try/catch sin bloquear,
     * limpia la cookie `httpOnly` con las mismas opciones (`httpOnly`, `secure`, `sameSite`, `path`)
     * y responde `200 OK` inmediatamente.
     */
    public logout = async (req: Request, res: Response): Promise<void> => {
        const rawToken =
            req.accessToken ||
            (req.headers.authorization?.startsWith('Bearer ')
                ? req.headers.authorization.slice(7).trim()
                : undefined);

        const refreshCookie: string | undefined = req.cookies?.refreshToken;

        let sessionId = req.user?.sessionId;
        let userId = req.user?.sub;

        if ((!sessionId || !userId) && rawToken) {
            const decoded = JwtManage.decodeTokenPayloadUnsafe(rawToken);
            if (decoded) {
                sessionId = sessionId || decoded.sessionId;
                userId = userId || decoded.sub;
            }
        }

        if ((!sessionId || !userId) && refreshCookie) {
            const decodedRefresh = JwtManage.decodeTokenPayloadUnsafe(refreshCookie);
            if (decodedRefresh) {
                sessionId = sessionId || decodedRefresh.sessionId;
                userId = userId || decodedRefresh.sub;
            }
        }

        await this.authService.logout(sessionId, userId, rawToken, refreshCookie);

        res.clearCookie('refreshToken', this.BASE_COOKIE_OPTIONS);

        const response = new SuccessResponse(
            null, 
            SUCCESS_MESSAGES.LOGOUT_SUCCESS, 
            SUCCESS_CODES.OK
        );
        
        res.status(response.httpCode).json(response.body);
    };

    /**
     * @description Inicia el proceso de restablecimiento de contraseña (solicitar correo).
     */
    public requestPasswordReset = async (req: Request, res: Response): Promise<void> => {
        const { email }: AuthLoginBody = req.body;

        await this.authService.requestPasswordReset(email);

        const response = new SuccessResponse(
            null,
            SUCCESS_MESSAGES.PASSWORD_RESET_INITIATED,
            SUCCESS_CODES.OK
        );
        
        res.status(response.httpCode).json(response.body);
    };

    /**
     * @description Maneja el cambio de contraseña usando el token de restablecimiento.
     */
    public changePassword = async (req: Request, res: Response): Promise<void> => {
        const password: string = req.body.password;
        const token: string = req.body.token;

        await this.authService.changePassword(token, password);
        
        const response = new SuccessResponse(
            null, 
            SUCCESS_MESSAGES.PASSWORD_CHANGED, 
            SUCCESS_CODES.OK
        );
        
        res.status(response.httpCode).json(response.body);
    };

    /**
     * @description Valida el correo electrónico del usuario usando el token del link.
     */
    public validateEmail = async (req: Request, res: Response): Promise<void> => {
        const accessToken: string = req.body.token;

        await this.authService.validateEmail(accessToken);
        
        const response = new SuccessResponse(
            null, 
            SUCCESS_MESSAGES.EMAIL_VALIDATION_SUCCESS, 
            SUCCESS_CODES.OK
        );
        
        res.status(response.httpCode).json(response.body);
    };

    /**
     * @description Reenvía el correo de validación al usuario autenticado.
     */
    public resendValidateEmail = async (req: Request, res: Response): Promise<void> => {
        if (!req.user) {
            throw new AppException('JWT_MISSING_PAYLOAD');
        }

        await this.authService.resendValidationEmail(req.user.email);
        
        const response = new SuccessResponse(
            null, 
            SUCCESS_MESSAGES.OPERATION_SUCCESSFUL,
            SUCCESS_CODES.OK
        );
        
        res.status(response.httpCode).json(response.body);
    };
}

// Exportar una instancia para usar en auth_routes.ts
export const authController = new AuthController();
