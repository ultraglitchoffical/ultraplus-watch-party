import { NextFunction, Request, Response } from 'express';
import { rateLimiter } from '../services/rateLimitService.js';

export function createIpRateLimitMiddleware(options: {
  bucketPrefix: string;
  maxRequests: number;
  windowMs: number;
}) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const ip =
      (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
      req.ip ||
      req.socket.remoteAddress ||
      'unknown';
    const key = `${options.bucketPrefix}:${ip}`;
    const check = rateLimiter.check(key, options.maxRequests, options.windowMs);

    if (!check.allowed) {
      res.setHeader('Retry-After', String(Math.ceil(check.retryAfterMs / 1000)));
      res.status(429).json({
        ok: false,
        error: 'Too many requests. Please slow down and try again shortly.'
      });
      return;
    }

    next();
  };
}
