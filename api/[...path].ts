import type { VercelRequest, VercelResponse } from '@vercel/node';
import { cors } from '../server/lib/cors';
import { getAuthUser } from '../server/lib/auth';
import { rateLimit } from '../server/lib/rate-limit';

// Route imports
import { login, register, me, forgotPassword, resendVerification } from '../server/routes/auth';
import { listCareers } from '../server/routes/careers';
import { followsIndex, followStatus, followById, friendsList } from '../server/routes/follows';
import { rankingsIndex } from '../server/routes/rankings';
import { messagesIndex, messagesByUser } from '../server/routes/messages';
import { notificationsIndex, unreadCounts } from '../server/routes/notifications';
import { professorsList, professorById, professorRequests, professorReviews, professorNicknameSuggestions } from '../server/routes/professors';
import { profileSuggestions, profileById } from '../server/routes/profiles';
import { publicationsIndex, publicationById, publicationLike, publicationComments, publicationCommentById } from '../server/routes/publications';
import { reportsIndex } from '../server/routes/reports';
import { resourcesIndex, resourceById } from '../server/routes/resources';
import { uploadsSignedUrl } from '../server/routes/uploads';
import { searchAll } from '../server/routes/search';
import { subjectsIndex, subjectsUser } from '../server/routes/subjects';
import { schedulesIndex, scheduleById } from '../server/routes/schedules';
import { tutoringIndex, tutoringOfferById, tutoringSessions, tutoringSessionById } from '../server/routes/tutoring';
import { settingsIndex } from '../server/routes/settings';
import { adminStats, adminUsers, adminPublications, adminProfessorRequests, adminNotifications, adminSubjects, adminProfessors, adminNicknameSuggestions } from '../server/routes/admin';
import { moderationRemovePublication, moderationRemoveComment, moderationRemoveReview, moderationWarnUser, moderationStats, moderationReports, moderationResolveReport, moderationUserHistory, moderationLog } from '../server/routes/moderation.routes';
import { pushPublicKey, pushSubscribe } from '../server/routes/push';
import { storiesFeed, storiesCreate, storiesDelete, storiesMarkViewed, storiesReact, storiesViewers } from '../server/routes/stories';

// Health check handler
function health(_req: VercelRequest, res: VercelResponse) {
    res.status(200).json({
        status: 'ok', service: 'PotroNET API',
        version: '1.0.0', timestamp: new Date().toISOString(),
    });
}

// Todo lo demás pide sesión: PotroNET es solo para la comunidad
const PUBLIC = new Set(['health', 'auth', 'careers', 'push']);

// Route definitions: [pattern, handler]
// Patterns with :param are matched dynamically
type Handler = (req: VercelRequest, res: VercelResponse, ...args: string[]) => Promise<VercelResponse | void> | VercelResponse | void;

interface Route {
    pattern: string[];
    handler: Handler;
}

const routes: Route[] = [
    // Health
    { pattern: ['health'], handler: health },

    // Auth
    { pattern: ['auth', 'login'], handler: login },
    { pattern: ['auth', 'register'], handler: register },
    { pattern: ['auth', 'me'], handler: me },
    { pattern: ['auth', 'forgot-password'], handler: forgotPassword },
    { pattern: ['auth', 'resend-verification'], handler: resendVerification },

    // Careers
    { pattern: ['careers'], handler: listCareers },

    // Follows
    { pattern: ['follows', 'friends'], handler: friendsList },
    { pattern: ['follows', 'status', ':userId'], handler: followStatus },
    { pattern: ['follows'], handler: followsIndex },
    { pattern: ['follows', ':userId'], handler: followById },

    // Rankings
    { pattern: ['rankings'], handler: rankingsIndex },

    // Messages
    { pattern: ['messages'], handler: messagesIndex },
    { pattern: ['messages', ':userId'], handler: messagesByUser },

    // Notifications
    { pattern: ['notifications'], handler: notificationsIndex },
    { pattern: ['unread'], handler: unreadCounts },

    // Push notifications (Web Push)
    { pattern: ['push', 'public-key'], handler: pushPublicKey },
    { pattern: ['push', 'subscribe'], handler: pushSubscribe },

    // Professors (specific routes before parameterized)
    { pattern: ['professors', 'requests'], handler: professorRequests },
    { pattern: ['professors', 'reviews'], handler: professorReviews },
    { pattern: ['professors'], handler: professorsList },
    { pattern: ['professors', ':id'], handler: professorById },
    { pattern: ['professors', ':id', 'nickname-suggestions'], handler: professorNicknameSuggestions },

    // Profiles
    { pattern: ['profiles', 'suggestions'], handler: profileSuggestions },
    { pattern: ['profiles', ':id'], handler: profileById },

    // Publications (specific routes before parameterized)
    { pattern: ['publications', ':id', 'likes'], handler: publicationLike },
    { pattern: ['publications', ':id', 'comments', ':commentId'], handler: publicationCommentById },
    { pattern: ['publications', ':id', 'comments'], handler: publicationComments },
    { pattern: ['publications'], handler: publicationsIndex },
    { pattern: ['publications', ':id'], handler: publicationById },

    // Stories
    { pattern: ['stories', 'feed'], handler: storiesFeed },
    { pattern: ['stories', ':id', 'view'], handler: (req, res, id) => storiesMarkViewed(req, res, id) },
    { pattern: ['stories', ':id', 'react'], handler: (req, res, id) => storiesReact(req, res, id) },
    { pattern: ['stories', ':id', 'viewers'], handler: (req, res, id) => storiesViewers(req, res, id) },
    { pattern: ['stories'], handler: storiesCreate },
    { pattern: ['stories', ':id'], handler: (req, res, id) => storiesDelete(req, res, id) },

    // Reports
    { pattern: ['reports'], handler: reportsIndex },

    // Resources
    { pattern: ['resources'], handler: resourcesIndex },
    { pattern: ['resources', ':id'], handler: resourceById },

    // Uploads (direct-to-R2 signed URLs)
    { pattern: ['uploads', 'signed-url'], handler: uploadsSignedUrl },

    // Search
    { pattern: ['search'], handler: searchAll },

    // Subjects
    { pattern: ['subjects', 'user'], handler: subjectsUser },
    { pattern: ['subjects'], handler: subjectsIndex },

    // Schedules (user weekly class schedule)
    { pattern: ['schedules'], handler: schedulesIndex },
    { pattern: ['schedules', ':id'], handler: scheduleById },

    // Settings
    { pattern: ['settings'], handler: settingsIndex },

    // Tutoring
    { pattern: ['tutoring', 'sessions', ':id'], handler: tutoringSessionById },
    { pattern: ['tutoring', 'sessions'], handler: tutoringSessions },
    { pattern: ['tutoring'], handler: tutoringIndex },
    { pattern: ['tutoring', ':id'], handler: tutoringOfferById },

    // Admin
    { pattern: ['admin', 'stats'], handler: adminStats },
    { pattern: ['admin', 'users'], handler: adminUsers },
    { pattern: ['admin', 'publications'], handler: adminPublications },
    { pattern: ['admin', 'professor-requests'], handler: adminProfessorRequests },
    { pattern: ['admin', 'professors'], handler: adminProfessors },
    { pattern: ['admin', 'nickname-suggestions'], handler: adminNicknameSuggestions },
    { pattern: ['admin', 'notifications'], handler: adminNotifications },
    { pattern: ['admin', 'subjects'], handler: adminSubjects },

    // Moderation (admin + sudo in-app)
    { pattern: ['moderation', 'stats'], handler: moderationStats },
    { pattern: ['moderation', 'reports'], handler: moderationReports },
    { pattern: ['moderation', 'log'], handler: moderationLog },
    { pattern: ['moderation', 'publications', ':id', 'remove'], handler: moderationRemovePublication },
    { pattern: ['moderation', 'comments', ':id', 'remove'], handler: moderationRemoveComment },
    { pattern: ['moderation', 'reviews', ':id', 'remove'], handler: moderationRemoveReview },
    { pattern: ['moderation', 'users', ':id', 'warn'], handler: moderationWarnUser },
    { pattern: ['moderation', 'users', ':id', 'history'], handler: moderationUserHistory },
    { pattern: ['moderation', 'reports', ':id'], handler: moderationResolveReport },
];

function matchRoute(pathSegments: string[]): { handler: Handler; params: string[] } | null {
    for (const route of routes) {
        if (route.pattern.length !== pathSegments.length) continue;

        let match = true;
        const params: string[] = [];

        for (let i = 0; i < route.pattern.length; i++) {
            if (route.pattern[i].startsWith(':')) {
                params.push(pathSegments[i]);
            } else if (route.pattern[i] !== pathSegments[i]) {
                match = false;
                break;
            }
        }

        if (match) return { handler: route.handler, params };
    }

    return null;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
    // Handle CORS
    if (cors(req, res)) return;

    // Extract path segments from the catch-all query
    let pathSegments: string[] = [];
    if (Array.isArray(req.query.path)) {
        pathSegments = req.query.path;
    } else if (typeof req.query.path === 'string') {
        pathSegments = req.query.path.split('/').filter(Boolean);
    } else if (req.url) {
        // Fallback to parsing req.url if req.query.path is missing
        pathSegments = req.url.split('?')[0].replace(/^\/api\/?/, '').split('/').filter(Boolean);
    }

    // Always ensure query parameters from req.url are explicitly merged into req.query
    // Vercel rewrites sometimes discard the native req.query when using [...path]
    if (req.url && req.url.includes('?')) {
        try {
            const urlObj = new URL(`http://localhost${req.url}`);
            urlObj.searchParams.forEach((val, key) => {
                if (key !== 'path' && req.query[key] === undefined) {
                    req.query[key] = val;
                }
            });
        } catch { /* ignore fallback errors */ }
    }

    // Rate limiting
    if (rateLimit(req, res, pathSegments)) return;

    // Find matching route
    const matched = matchRoute(pathSegments);

    if (!matched) {
        return res.status(404).json({ error: 'Endpoint not found' });
    }

    try {
        if (!PUBLIC.has(pathSegments[0]) && !await getAuthUser(req)) return res.status(401).json({ error: 'No autenticado' });
        await matched.handler(req, res, ...matched.params);
    } catch (err) {
        console.error(`Error in /api/${pathSegments.join('/')}:`, err);
        res.status(500).json({ error: 'Error interno del servidor' });
    }
}
