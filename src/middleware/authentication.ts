import { NextFunction, Request, Response } from 'express';
import { AuthenticatedMemberContext } from '../types/participant.js';
import { verifyOptionalSupabaseJwt } from '../services/tokenService.js';

declare global {
  namespace Express {
    interface Request {
      authMember?: AuthenticatedMemberContext | null;
    }
  }
}

export function attachOptionalAuth(req: Request, _res: Response, next: NextFunction): void {
  const header = req.headers.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    const token = header.slice(7).trim();
    req.authMember = verifyOptionalSupabaseJwt(token);
  } else {
    req.authMember = null;
  }
  next();
}
