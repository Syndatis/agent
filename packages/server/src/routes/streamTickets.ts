import { Router } from 'express';

import { requireAuth } from './auth.js';
import { issueStreamTicket, StreamTicketCapacityError } from './streamTicketStore.js';

export function createStreamTicketsRouter(): Router {
  const router = Router();
  router.post('/', requireAuth, (req, res) => {
    const path = typeof req.body?.path === 'string' ? req.body.path : '';
    try {
      res.status(201).json(issueStreamTicket(path));
    } catch (error) {
      res.status(error instanceof StreamTicketCapacityError ? 429 : 400).json({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
  return router;
}
