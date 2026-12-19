import { Router } from 'express';
import { authenticate, requireAdmin } from '../../middleware/auth.js';
import { asyncHandler } from '../../utils/helpers.js';
import {
  createSchedule,
  deleteSchedule,
  getOptions,
  listSchedules,
  previewMis,
  sendTest,
  updateSchedule,
} from './clientMis.service.js';
import { history, sendAgain, sendToClient, setStatus } from './clientMis.sender.js';

const router = Router();
router.use(authenticate, requireAdmin);

const send = (handler, status = 200) =>
  asyncHandler(async (req, res) => {
    res.status(status).json({ data: await handler(req) });
  });

router.get('/', send(() => listSchedules()));
router.get('/options', send(() => getOptions()));
router.post('/preview', send((req) => previewMis(req.body)));
router.post('/', send(createSchedule, 201));
router.put('/:id', send((req) => updateSchedule(req)));
router.delete('/:id', send((req) => deleteSchedule(req)));
router.post('/:id/test', send((req) => sendTest(req)));

router.post('/:id/status', send(setStatus));
router.post('/:id/send', send(sendToClient));
router.post('/:id/send-again', send(sendAgain));
router.get('/:id/history', send(history));

export default router;
