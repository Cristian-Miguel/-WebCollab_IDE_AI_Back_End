import { Router } from 'express';
import { body, param } from 'express-validator';
import { UserController } from './user_controller';
import { dataValidate } from '../../core/config/data_validate';
import { AuthMiddleware } from '../auth/auth_middleware';
import { PASSWORD_REGEX } from '../auth/auth.validator';
import { ERROR_MESSAGES } from '../../core/const/error_message';
import { ROLES } from '../../core/const/roles';
import { asyncWrapper } from '../../core/config/async_wrapper';

const router = Router();
const userController: UserController = new UserController();

/**
 * @route GET /api/v1/users/me
 * @desc Obtiene el perfil del usuario autenticado
 * @access Private (JWT)
 */
router.get('/me', [
    asyncWrapper(AuthMiddleware.validateToken),
    asyncWrapper(userController.getMe),
]);

/**
 * @route PATCH /api/v1/users/me
 * @desc Actualiza fullName, birthDate, profileImageUrl y/o cambio opcional de contraseña del usuario autenticado
 * @access Private (JWT)
 */
router.patch('/me', [
    asyncWrapper(AuthMiddleware.validateToken),
    body('fullName')
        .optional()
        .isString()
        .withMessage(ERROR_MESSAGES.INVALID_FORMAT.message)
        .trim()
        .isLength({ min: 3, max: 80 })
        .withMessage('El nombre completo debe tener entre 3 y 80 caracteres.'),
    body('birthDate')
        .optional()
        .isISO8601()
        .withMessage('La fecha de nacimiento debe tener un formato ISO válido (YYYY-MM-DD).'),
    body('profileImageUrl')
        .optional({ values: 'null' })
        .isString()
        .withMessage(ERROR_MESSAGES.INVALID_FORMAT.message),
    body('newPassword')
        .optional({ checkFalsy: true })
        .isLength({ min: 8, max: 16 })
        .withMessage(ERROR_MESSAGES.INVALID_PASSWORD_LENGTH.message)
        .matches(PASSWORD_REGEX)
        .withMessage(ERROR_MESSAGES.INVALID_PASSWORD_FORMAT.message),
    body('password')
        .optional({ checkFalsy: true })
        .isLength({ min: 8, max: 16 })
        .withMessage(ERROR_MESSAGES.INVALID_PASSWORD_LENGTH.message)
        .matches(PASSWORD_REGEX)
        .withMessage(ERROR_MESSAGES.INVALID_PASSWORD_FORMAT.message),
    body('currentPassword')
        .optional({ checkFalsy: true })
        .isString()
        .withMessage(ERROR_MESSAGES.INVALID_FORMAT.message),
    dataValidate,
    asyncWrapper(userController.updateMe),
]);

router.post('', [
    asyncWrapper(AuthMiddleware.validateToken),
    AuthMiddleware.checkRole([ROLES.ADMIN]),
    body('email').exists().withMessage(ERROR_MESSAGES.REQUIRED_FIELD.message).isEmail().withMessage(ERROR_MESSAGES.INVALID_FORMAT.message),
    body('password').exists().withMessage(ERROR_MESSAGES.REQUIRED_FIELD.message).isLength({ min: 8, max: 16 }).withMessage(ERROR_MESSAGES.INVALID_PASSWORD_LENGTH.message)
        .matches(PASSWORD_REGEX).withMessage(ERROR_MESSAGES.INVALID_PASSWORD_FORMAT.message),
    body('fullName').exists().withMessage(ERROR_MESSAGES.REQUIRED_FIELD.message),
    dataValidate,
    asyncWrapper(userController.create)
]);

router.put('', [
    asyncWrapper(AuthMiddleware.validateToken),
    AuthMiddleware.checkRole([ROLES.ADMIN, ROLES.CUSTOMER, ROLES.SUPPORT]),
    body('email').exists().withMessage(ERROR_MESSAGES.REQUIRED_FIELD.message).isEmail().withMessage(ERROR_MESSAGES.INVALID_FORMAT.message),
    body('password').exists().withMessage(ERROR_MESSAGES.REQUIRED_FIELD.message).isLength({ min: 8, max: 16 }).withMessage(ERROR_MESSAGES.INVALID_PASSWORD_LENGTH.message)
        .matches(PASSWORD_REGEX).withMessage(ERROR_MESSAGES.INVALID_PASSWORD_FORMAT.message),
    body('fullName').exists().withMessage(ERROR_MESSAGES.REQUIRED_FIELD.message),
    dataValidate,
    asyncWrapper(userController.update)
]);

router.delete('/:uuid', [
    asyncWrapper(AuthMiddleware.validateToken),
    AuthMiddleware.checkRole([ROLES.ADMIN, ROLES.CUSTOMER]),
    param('uuid').exists().withMessage(ERROR_MESSAGES.REQUIRED_FIELD.message).isUUID().withMessage(ERROR_MESSAGES.INVALID_FORMAT.message),
    dataValidate,
    asyncWrapper(userController.deleteUser)
]);

router.get('/:uuid', [
    asyncWrapper(AuthMiddleware.validateToken),
    AuthMiddleware.checkRole([ROLES.ADMIN, ROLES.CUSTOMER, ROLES.SUPPORT]),
    param('uuid').exists().withMessage(ERROR_MESSAGES.REQUIRED_FIELD.message).isUUID().withMessage(ERROR_MESSAGES.INVALID_FORMAT.message),
    dataValidate,
    asyncWrapper(userController.getUserByUuid)
]);

router.post('/paginate', [
    asyncWrapper(AuthMiddleware.validateToken),
    AuthMiddleware.checkRole([ROLES.ADMIN, ROLES.SUPPORT]),
    body('filterBy').optional({ checkFalsy: true }).isArray().withMessage(ERROR_MESSAGES.INVALID_FORMAT.message),
    body('filterBy.*.value').exists().withMessage(ERROR_MESSAGES.REQUIRED_FIELD.message),
    body('filterBy.*.field').exists().withMessage(ERROR_MESSAGES.REQUIRED_FIELD.message).isString().withMessage(ERROR_MESSAGES.INVALID_FORMAT.message),
    body('filterBy.*.operator').exists().withMessage(ERROR_MESSAGES.REQUIRED_FIELD.message).isString().withMessage(ERROR_MESSAGES.INVALID_FORMAT.message),
    
    body('orderBy').optional({ checkFalsy: true }).isObject().withMessage(ERROR_MESSAGES.INVALID_FORMAT.message),
    body('orderBy.field').optional({ checkFalsy: true }).exists().withMessage(ERROR_MESSAGES.REQUIRED_FIELD.message).isString().withMessage(ERROR_MESSAGES.INVALID_FORMAT.message),
    body('orderBy.operator').optional({ checkFalsy: true }).exists().withMessage(ERROR_MESSAGES.REQUIRED_FIELD.message).isString().withMessage(ERROR_MESSAGES.INVALID_FORMAT.message),

    body('page').exists().withMessage(ERROR_MESSAGES.REQUIRED_FIELD.message).isNumeric().withMessage(ERROR_MESSAGES.INVALID_FORMAT.message),
    body('limit').exists().withMessage(ERROR_MESSAGES.REQUIRED_FIELD.message).isNumeric().withMessage(ERROR_MESSAGES.INVALID_FORMAT.message),

    dataValidate,
    asyncWrapper(userController.paginateUsers)
]);

export default router;
