import crypto from 'node:crypto';
import { NextFunction, Request, Response } from 'express';
import { getEnvironment } from '../config/environment.js';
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
      cleanupTriggerSource?: 'manual' | 'cron';
    }
  }
}

export function isVerifiedAdminMember(member?: AuthenticatedMemberContext | null): boolean {
  if (!member || !member.userId) return false;
  if (member.appMetadataAdmin === true || member.appMetadataRole?.toLowerCase() === 'admin') {
    return true;
  }
  const email = member.email?.trim().toLowerCase();
  if (!email) return false;
  if (member.emailVerified === false) return false;
  const env = getEnvironment();
  return env.adminEmails.includes(email);
}

function timingSafeSecretMatch(provided: string, expected: string): boolean {
  if (!provided || !expected || expected.length < 16) return false;
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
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

export function requireWatchPartyAdmin(req: Request, res: Response, next: NextFunction): void {
  if (req.authError) {
    const code = req.authError.reason === 'expired' ? 'AUTH_EXPIRED' : 'INVALID_AUTH_TOKEN';
    res.status(401).json({ ok: false, code, error: req.authError.message });
    return;
  }
  if (!req.authMember) {
    res.status(401).json({
      ok: false,
      code: 'UNAUTHORIZED',
      error: 'Administrator authentication is required.'
    });
    return;
  }
  if (!isVerifiedAdminMember(req.authMember)) {
    res.status(403).json({
      ok: false,
      code: 'FORBIDDEN',
      error: 'Administrator privileges are required to manage Watch Party rooms.'
    });
    return;
  }
  next();
}

export function requireAdminOrCleanupSecret(req: Request, res: Response, next: NextFunction): void {
  const secretHeader = req.headers['x-cleanup-secret'];
  const providedSecret = typeof secretHeader === 'string' ? secretHeader.trim() : '';
  const env = getEnvironment();

  if (providedSecret) {
    if (!env.cleanupJobSecret || !timingSafeSecretMatch(providedSecret, env.cleanupJobSecret)) {
      res.status(403).json({
        ok: false,
        code: 'FORBIDDEN',
        error: 'Invalid or unconfigured Watch Party cleanup job secret.'
      });
      return;
    }
    req.cleanupTriggerSource = 'cron';
    next();
    return;
  }

  if (req.authError) {
    const code = req.authError.reason === 'expired' ? 'AUTH_EXPIRED' : 'INVALID_AUTH_TOKEN';
    res.status(401).json({ ok: false, code, error: req.authError.message });
    return;
  }
  if (!req.authMember) {
    res.status(401).json({
      ok: false,
      code: 'UNAUTHORIZED',
      error: 'Administrator authentication or valid cleanup secret required.'
    });
    return;
  }
  if (!isVerifiedAdminMember(req.authMember)) {
    res.status(403).json({
      ok: false,
      code: 'FORBIDDEN',
      error: 'Administrator privileges are required.'
    });
    return;
  }

  req.cleanupTriggerSource = 'manual';
  next();
}
