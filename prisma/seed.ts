import 'dotenv/config';
import {
    PrismaClient,
    Role,
    User,
    ROLE_TYPE,
    EstadoSesion,
    RolParticipante,
    Prisma,
} from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { faker } from '@faker-js/faker/locale/es_MX';
import * as bcrypt from 'bcryptjs';
import * as crypto from 'crypto';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
    throw new Error('DATABASE_URL must be configured before running the seed.');
}

const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString }),
});

const TEST_USER_EMAIL = 'admin@example.com';
const TEST_USER_PASSWORD = 'Password123!';
const BCRYPT_ROUNDS = 10;

// Deterministic seed for Faker so upserts remain consistent across executions
faker.seed(20261125);

interface SeedUserSpec {
    id: string;
    email: string;
    fullName: string;
    roleType: ROLE_TYPE;
}

const USERS_SPEC: SeedUserSpec[] = [
    {
        id: '00000000-0000-4000-a000-000000000001',
        email: TEST_USER_EMAIL,
        fullName: 'Cristian Administrador',
        roleType: ROLE_TYPE.ADMINISTRATOR,
    },
    {
        id: '00000000-0000-4000-a000-000000000002',
        email: 'soporte@example.com',
        fullName: 'Elena Soporte Técnico',
        roleType: ROLE_TYPE.SUPPORT,
    },
    {
        id: '00000000-0000-4000-a000-000000000003',
        email: 'carlos.dev@example.com',
        fullName: 'Carlos Mendoza',
        roleType: ROLE_TYPE.CUSTOMER,
    },
    {
        id: '00000000-0000-4000-a000-000000000004',
        email: 'sofia.frontend@example.com',
        fullName: 'Sofía Ramírez',
        roleType: ROLE_TYPE.CUSTOMER,
    },
    {
        id: '00000000-0000-4000-a000-000000000005',
        email: 'mateo.fullstack@example.com',
        fullName: 'Mateo Hernández',
        roleType: ROLE_TYPE.CUSTOMER,
    },
    {
        id: '00000000-0000-4000-a000-000000000006',
        email: 'valeria.ux@example.com',
        fullName: 'Valeria Torres',
        roleType: ROLE_TYPE.CUSTOMER,
    },
];

async function main() {
    console.log('🌱 Iniciando seed idempotente de la base de datos...');

    // 1. Roles (ADMINISTRATOR, CUSTOMER, SUPPORT)
    const rolesMap = await upsertRoles();
    console.log(`✅ Roles sincronizados: ${Object.keys(rolesMap).join(', ')}`);

    // 2. Users (Mínimo 5 usuarios con contraseñas hasheadas con bcryptjs)
    const hashedPassword = await bcrypt.hash(TEST_USER_PASSWORD, BCRYPT_ROUNDS);
    const users = await upsertUsers(rolesMap, hashedPassword);
    console.log(`✅ Usuarios sincronizados: ${users.length}`);

    // 3. SesionUsuario & RevokedToken
    await upsertUserSessionsAndRevokedTokens(users);
    console.log('✅ Sesiones de usuario (SesionUsuario) y tokens revocados sincronizados.');

    // 4. SesionColaborativa
    const sessions = await upsertCollaborativeSessions(users);
    console.log(`✅ Sesiones colaborativas sincronizadas: ${sessions.length}`);

    // 5. ParticipanteSesion
    await upsertSessionParticipants(sessions, users);
    console.log('✅ Participantes de sesión (ParticipanteSesion) sincronizados.');

    // 6. ArchivoProyecto
    await upsertProjectFiles(sessions);
    console.log('✅ Archivos de proyecto (ArchivoProyecto) sincronizados.');

    // 7. HistorialCambios
    await upsertChangeHistory(sessions, users);
    console.log('✅ Historial de cambios (HistorialCambios) sincronizado.');

    // 8. MensajeChat
    await upsertChatMessages(sessions, users);
    console.log('✅ Mensajes de chat (MensajeChat) sincronizados.');

    // 9. SugerenciaIA
    await upsertAISuggestions(sessions, users);
    console.log('✅ Sugerencias de IA (SugerenciaIA) sincronizadas.');

    console.log('\n============================================================');
    console.log('🚀 SEED COMPLETADO EXITOSAMENTE');
    console.log('🔑 Credenciales de usuario de prueba:');
    console.log(`   Email:    ${TEST_USER_EMAIL}`);
    console.log(`   Password: ${TEST_USER_PASSWORD}`);
    console.log('============================================================\n');
}

async function upsertRoles(): Promise<Record<ROLE_TYPE, Role>> {
    const definitions: Array<{ name: ROLE_TYPE; description: string }> = [
        {
            name: ROLE_TYPE.ADMINISTRATOR,
            description: 'Rol administrador con acceso completo a la plataforma y métricas globales',
        },
        {
            name: ROLE_TYPE.CUSTOMER,
            description: 'Rol desarrollador para crear y colaborar en sesiones de código en tiempo real',
        },
        {
            name: ROLE_TYPE.SUPPORT,
            description: 'Rol de soporte técnico para diagnóstico y asistencia de sesiones',
        },
    ];

    const map = {} as Record<ROLE_TYPE, Role>;

    for (const def of definitions) {
        const role = await prisma.role.upsert({
            where: { name: def.name },
            update: {
                description: def.description,
                isActive: true,
            },
            create: {
                name: def.name,
                description: def.description,
                isActive: true,
            },
        });
        map[def.name] = role;
    }

    return map;
}

async function upsertUsers(rolesMap: Record<ROLE_TYPE, Role>, hashedPassword: string): Promise<User[]> {
    const savedUsers: User[] = [];

    for (const spec of USERS_SPEC) {
        const role = rolesMap[spec.roleType];
        const birthDate = faker.date.birthdate({ min: 21, max: 48, mode: 'age' });
        const avatar = faker.image.avatar();

        const user = await prisma.user.upsert({
            where: { email: spec.email },
            update: {
                fullName: spec.fullName,
                password: hashedPassword,
                roleId: role.id,
                isEmailVerified: true,
                isAccountLocked: false,
                isDeleted: false,
                loginAttempts: 0,
            },
            create: {
                id: spec.id,
                email: spec.email,
                password: hashedPassword,
                fullName: spec.fullName,
                profileImageUrl: avatar,
                roleId: role.id,
                birthDate,
                isEmailVerified: true,
                isAccountLocked: false,
                isDeleted: false,
                loginAttempts: 0,
                lastLogin: new Date(),
            },
        });

        savedUsers.push(user);
    }

    return savedUsers;
}

async function upsertUserSessionsAndRevokedTokens(users: User[]): Promise<void> {
    const now = Date.now();

    for (let i = 0; i < users.length; i++) {
        const user = users[i];
        const sessionId = `00000000-0000-4000-b000-00000000000${i + 1}`;
        const refreshHash = crypto
            .createHash('sha256')
            .update(`seed-refresh-token-user-${user.id}`)
            .digest('hex');

        await prisma.sesionUsuario.upsert({
            where: { refreshTokenHash: refreshHash },
            update: {
                ip: faker.internet.ipv4(),
                userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0',
                isValid: true,
                expiresAt: new Date(now + 7 * 24 * 60 * 60 * 1000),
                userId: user.id,
            },
            create: {
                id: sessionId,
                refreshTokenHash: refreshHash,
                ip: faker.internet.ipv4(),
                userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0',
                isValid: true,
                expiresAt: new Date(now + 7 * 24 * 60 * 60 * 1000),
                userId: user.id,
            },
        });

        const revokedTokenId = `00000000-0000-4000-b100-00000000000${i + 1}`;
        const revokedHash = crypto
            .createHash('sha256')
            .update(`seed-revoked-token-user-${user.id}`)
            .digest('hex');

        await prisma.revokedToken.upsert({
            where: { tokenHash: revokedHash },
            update: {
                expiresAt: new Date(now + 24 * 60 * 60 * 1000),
                userId: user.id,
            },
            create: {
                id: revokedTokenId,
                tokenHash: revokedHash,
                expiresAt: new Date(now + 24 * 60 * 60 * 1000),
                userId: user.id,
            },
        });
    }
}

async function upsertCollaborativeSessions(users: User[]) {
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;

    const sessionConfigs = [
        {
            id: '00000000-0000-4000-c000-000000000001',
            nombre: 'Landing Page E-Commerce Reactivo',
            descripcion: 'Diseño colaborativo de landing page con catálogo interactivo y carrito en vivo.',
            propietarioId: users[0].id,
            estado: EstadoSesion.ACTIVA,
            daysAgo: 0,
        },
        {
            id: '00000000-0000-4000-c000-000000000002',
            nombre: 'Dashboard Analítico FinTech CSS Grid',
            descripcion: 'Maquetación de tarjetas financieras y gráficas SVG adaptables con modo oscuro.',
            propietarioId: users[0].id,
            estado: EstadoSesion.ACTIVA,
            daysAgo: 1,
        },
        {
            id: '00000000-0000-4000-c000-000000000003',
            nombre: 'Motor de Animaciones Canvas & WebGL',
            descripcion: 'Prototipo de partículas interactivas en JavaScript puro a 60 FPS.',
            propietarioId: users[2].id,
            estado: EstadoSesion.ACTIVA,
            daysAgo: 2,
        },
        {
            id: '00000000-0000-4000-c000-000000000004',
            nombre: 'Componentes Web Accesibles (WAI-ARIA)',
            descripcion: 'Implementación de modales, tabs y acordeones semánticos sin dependencias.',
            propietarioId: users[3].id,
            estado: EstadoSesion.ACTIVA,
            daysAgo: 3,
        },
        {
            id: '00000000-0000-4000-c000-000000000005',
            nombre: 'Calculadora Hipotecaria en Tiempo Real',
            descripcion: 'Simulador con tabla de amortización dinámica y validación de formularios.',
            propietarioId: users[0].id,
            estado: EstadoSesion.ARCHIVADA,
            daysAgo: 4,
        },
        {
            id: '00000000-0000-4000-c000-000000000006',
            nombre: 'Juego Arcade Retro en HTML5',
            descripcion: 'Clon colaborativo de Breakout con sistema de puntuación y colisiones.',
            propietarioId: users[4].id,
            estado: EstadoSesion.ARCHIVADA,
            daysAgo: 5,
        },
        {
            id: '00000000-0000-4000-c000-000000000007',
            nombre: 'Sistema de Diseño Tokens & Variables CSS',
            descripcion: 'Arquitectura de tokens de color, tipografía y espaciado reutilizable.',
            propietarioId: users[1].id,
            estado: EstadoSesion.CERRADA,
            daysAgo: 6,
        },
    ];

    const savedSessions = [];

    for (const cfg of sessionConfigs) {
        const createdAt = new Date(now - cfg.daysAgo * dayMs);
        const session = await prisma.sesionColaborativa.upsert({
            where: { id: cfg.id },
            update: {
                nombre: cfg.nombre,
                descripcion: cfg.descripcion,
                propietarioId: cfg.propietarioId,
                estado: cfg.estado,
            },
            create: {
                id: cfg.id,
                nombre: cfg.nombre,
                descripcion: cfg.descripcion,
                propietarioId: cfg.propietarioId,
                estado: cfg.estado,
                createdAt,
            },
        });
        savedSessions.push(session);
    }

    return savedSessions;
}

async function upsertSessionParticipants(
    sessions: Prisma.SesionColaborativaGetPayload<{}>[],
    users: User[]
): Promise<void> {
    for (let sIdx = 0; sIdx < sessions.length; sIdx++) {
        const session = sessions[sIdx];

        await prisma.participanteSesion.upsert({
            where: {
                usuarioId_sesionId: {
                    usuarioId: session.propietarioId,
                    sesionId: session.id,
                },
            },
            update: {
                rol: RolParticipante.PROPIETARIO,
                activo: session.estado === EstadoSesion.ACTIVA,
            },
            create: {
                id: `00000000-0000-4000-d000-000000000${sIdx + 1}01`,
                usuarioId: session.propietarioId,
                sesionId: session.id,
                rol: RolParticipante.PROPIETARIO,
                activo: session.estado === EstadoSesion.ACTIVA,
            },
        });

        const collaborators = users
            .filter((u) => u.id !== session.propietarioId)
            .slice(0, 2);

        for (let cIdx = 0; cIdx < collaborators.length; cIdx++) {
            const collaborator = collaborators[cIdx];
            await prisma.participanteSesion.upsert({
                where: {
                    usuarioId_sesionId: {
                        usuarioId: collaborator.id,
                        sesionId: session.id,
                    },
                },
                update: {
                    rol: RolParticipante.COLABORADOR,
                    activo: session.estado === EstadoSesion.ACTIVA,
                },
                create: {
                    id: `00000000-0000-4000-d000-000000000${sIdx + 1}0${cIdx + 2}`,
                    usuarioId: collaborator.id,
                    sesionId: session.id,
                    rol: RolParticipante.COLABORADOR,
                    activo: session.estado === EstadoSesion.ACTIVA,
                },
            });
        }
    }
}

async function upsertProjectFiles(
    sessions: Prisma.SesionColaborativaGetPayload<{}>[]
): Promise<void> {
    const codeSamples = [
        {
            html: `<main class="hero-container">\n  <header class="navbar">\n    <h1>ShopLive IDE</h1>\n    <button id="cart-btn" class="btn-primary">Carrito (0)</button>\n  </header>\n  <section id="product-grid" class="grid"></section>\n</main>`,
            css: `.hero-container { font-family: 'Inter', sans-serif; max-width: 1200px; margin: 0 auto; padding: 2rem; }\n.navbar { display: flex; justify-content: space-between; align-items: center; }\n.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 1.5rem; margin-top: 2rem; }\n.btn-primary { background: #5b56dd; color: #fff; border: none; padding: 0.75rem 1.25rem; border-radius: 8px; cursor: pointer; }`,
            javascript: `const products = [\n  { id: 1, name: 'Teclado Mecánico RGB', price: 129.99 },\n  { id: 2, name: 'Monitor UltraWide 34"', price: 499.00 },\n  { id: 3, name: 'Auriculares Studio Pro', price: 189.50 }\n];\nlet cartCount = 0;\nconst grid = document.getElementById('product-grid');\nconst cartBtn = document.getElementById('cart-btn');\nproducts.forEach((product) => {\n  const card = document.createElement('article');\n  card.className = 'product-card';\n  card.innerHTML = \`<h3>\${product.name}</h3><p>$\${product.price}</p><button>Agregar</button>\`;\n  card.querySelector('button').addEventListener('click', () => {\n    cartCount += 1;\n    cartBtn.textContent = \`Carrito (\${cartCount})\`;\n  });\n  grid.appendChild(card);\n});`,
        },
        {
            html: `<div class="dashboard-shell">\n  <h2>Resumen Financiero</h2>\n  <div class="kpi-row">\n    <div class="kpi-card"><span class="label">Ingresos</span><strong id="rev-val">$48,920</strong></div>\n    <div class="kpi-card"><span class="label">Transacciones</span><strong id="tx-val">1,420</strong></div>\n  </div>\n</div>`,
            css: `.dashboard-shell { background: #0f172a; color: #f8fafc; padding: 2rem; border-radius: 16px; }\n.kpi-row { display: grid; grid-template-columns: repeat(2, 1fr); gap: 1rem; }\n.kpi-card { background: #1e293b; padding: 1.5rem; border-radius: 12px; display: flex; flex-direction: column; gap: 0.5rem; }\n.label { color: #94a3b8; font-size: 0.875rem; }`,
            javascript: `function animateCounter(elementId, target) {\n  const el = document.getElementById(elementId);\n  if (!el) return;\n  let current = 0;\n  const step = Math.ceil(target / 30);\n  const timer = setInterval(() => {\n    current += step;\n    if (current >= target) {\n      current = target;\n      clearInterval(timer);\n    }\n    el.textContent = current.toLocaleString('es-MX');\n  }, 25);\n}\nanimateCounter('tx-val', 1420);`,
        },
        {
            html: `<canvas id="particle-canvas" width="800" height="450"></canvas>`,
            css: `body { margin: 0; background: #090d16; display: grid; place-items: center; min-height: 100vh; }\n#particle-canvas { border: 1px solid #1e293b; border-radius: 12px; box-shadow: 0 20px 50px rgba(0,0,0,0.5); }`,
            javascript: `const canvas = document.getElementById('particle-canvas');\nconst ctx = canvas.getContext('2d');\nconst particles = Array.from({ length: 45 }, () => ({\n  x: Math.random() * canvas.width,\n  y: Math.random() * canvas.height,\n  vx: (Math.random() - 0.5) * 2.5,\n  vy: (Math.random() - 0.5) * 2.5,\n  r: Math.random() * 3 + 1.5\n}));\nfunction render() {\n  ctx.clearRect(0, 0, canvas.width, canvas.height);\n  particles.forEach((p) => {\n    p.x = (p.x + p.vx + canvas.width) % canvas.width;\n    p.y = (p.y + p.vy + canvas.height) % canvas.height;\n    ctx.beginPath();\n    ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);\n    ctx.fillStyle = '#38bdf8';\n    ctx.fill();\n  });\n  requestAnimationFrame(render);\n}\nrender();`,
        },
    ];

    for (let i = 0; i < sessions.length; i++) {
        const session = sessions[i];
        const sample = codeSamples[i % codeSamples.length];
        const fileId = `00000000-0000-4000-e000-00000000000${i + 1}`;

        await prisma.archivoProyecto.upsert({
            where: { sesionId: session.id },
            update: {
                html: sample.html,
                css: sample.css,
                javascript: sample.javascript,
            },
            create: {
                id: fileId,
                sesionId: session.id,
                html: sample.html,
                css: sample.css,
                javascript: sample.javascript,
            },
        });
    }
}

async function upsertChangeHistory(
    sessions: Prisma.SesionColaborativaGetPayload<{}>[],
    users: User[]
): Promise<void> {
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    const changeDescriptions = [
        'Sincronización CRDT: estructura semántica HTML5 actualizada',
        'Refactorización de estilos CSS Grid y variables de tema',
        'Optimización de manejadores de eventos en JavaScript ES6+',
        'Integración de sugerencia generada por IA en componente principal',
    ];

    let counter = 1;
    for (let sIdx = 0; sIdx < sessions.length; sIdx++) {
        const session = sessions[sIdx];
        for (let cIdx = 0; cIdx < 3; cIdx++) {
            const id = `00000000-0000-4000-f000-${String(counter).padStart(12, '0')}`;
            const user = users[(sIdx + cIdx) % users.length];
            const daysOffset = (sIdx + cIdx) % 7;
            const createdAt = new Date(now - daysOffset * dayMs - cIdx * 3600000);

            await prisma.historialCambios.upsert({
                where: { id },
                update: {
                    usuarioId: user.id,
                    sesionId: session.id,
                    detalleCambio: `${changeDescriptions[(sIdx + cIdx) % changeDescriptions.length]} (${session.nombre})`,
                },
                create: {
                    id,
                    usuarioId: user.id,
                    sesionId: session.id,
                    detalleCambio: `${changeDescriptions[(sIdx + cIdx) % changeDescriptions.length]} (${session.nombre})`,
                    createdAt,
                },
            });
            counter++;
        }
    }
}

async function upsertChatMessages(
    sessions: Prisma.SesionColaborativaGetPayload<{}>[],
    users: User[]
): Promise<void> {
    const messages = [
        '¡Hola equipo! He inicializado la estructura base en HTML.',
        'Excelente, yo me encargo de los estilos responsivos con Flexbox y CSS Grid.',
        'Acabo de conectar la lógica reactiva en JavaScript y las pruebas en el sandbox.',
    ];

    let counter = 1;
    for (let sIdx = 0; sIdx < sessions.length; sIdx++) {
        const session = sessions[sIdx];
        for (let mIdx = 0; mIdx < messages.length; mIdx++) {
            const id = `00000000-0000-4000-a100-${String(counter).padStart(12, '0')}`;
            const author = users[(sIdx + mIdx) % users.length];

            await prisma.mensajeChat.upsert({
                where: { id },
                update: {
                    usuarioId: author.id,
                    sesionId: session.id,
                    contenido: messages[mIdx],
                },
                create: {
                    id,
                    usuarioId: author.id,
                    sesionId: session.id,
                    contenido: messages[mIdx],
                },
            });
            counter++;
        }
    }
}

async function upsertAISuggestions(
    sessions: Prisma.SesionColaborativaGetPayload<{}>[],
    users: User[]
): Promise<void> {
    const aiPromptsAndResponses = [
        {
            prompt: 'Optimiza esta función para evitar reflujos innecesarios en el DOM al renderizar tarjetas.',
            respuesta: 'Utiliza DocumentFragment para agrupar las inserciones en memoria antes de hacer appendChild al contenedor principal.',
        },
        {
            prompt: 'Genera una regla CSS moderna para un grid auto-ajustable sin media queries.',
            respuesta: 'Usa grid-template-columns: repeat(auto-fit, minmax(min(100%, 260px), 1fr)); con gap: 1.5rem; para lograr diseño adaptable.',
        },
    ];

    let counter = 1;
    for (let sIdx = 0; sIdx < sessions.length; sIdx++) {
        const session = sessions[sIdx];
        for (let aIdx = 0; aIdx < aiPromptsAndResponses.length; aIdx++) {
            const id = `00000000-0000-4000-a200-${String(counter).padStart(12, '0')}`;
            const user = users[(sIdx + aIdx) % users.length];
            const item = aiPromptsAndResponses[aIdx];

            await prisma.sugerenciaIA.upsert({
                where: { id },
                update: {
                    sesionId: session.id,
                    usuarioId: user.id,
                    prompt: item.prompt,
                    respuesta: item.respuesta,
                },
                create: {
                    id,
                    sesionId: session.id,
                    usuarioId: user.id,
                    prompt: item.prompt,
                    respuesta: item.respuesta,
                },
            });
            counter++;
        }
    }
}

main()
    .catch((e) => {
        console.error('❌ Error ejecutando el seed:', e);
        process.exit(1);
    })
    .finally(async () => {
        await prisma.$disconnect();
    });
