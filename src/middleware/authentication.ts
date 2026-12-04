import { NextFunction, Request, Response } from 'express';
import { AuthenticatedMemberContext } from '../types/participant.js';
import { verifySupabaseJwtDetailed } from '../services/tokenService.js';

declare global {
  namespace Express {
    interface Request {
      authMember?: AuthenticatedMemberContext | null;
      authError?: {
        reason: 'missing' | 'expired' | 'invalid' | 'unconfigured';
        message: string;
      } | null;
    }
  }
}

export async function attachOptionalAuth(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const header = req.headers.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    const token = header.slice(7).trim();
    if (token) {
      const verified = await verifySupabaseJwtDetailed(token);
      if (verified.valid) {
        req.authMember = verified.member;
        req.authError = null;
      } else {
        req.authMember = null;
        req.authError = {
          reason: verified.reason,
          message: verified.error
        };
      }
      next();
      return;
    }
  }

  req.authMember = null;
  req.authError = null;
  next();
}
