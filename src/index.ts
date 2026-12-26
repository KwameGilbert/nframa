import { createServer } from "node:http";
import { Server } from "socket.io";
import { createLogger } from "./config/logger.js";
import { exitOnUncaughtErrors } from "./config/processErrors.js";
import { runCronJobsUntilStopped } from "./crons/scheduler.js";
import { app } from "./app.js";
import { socketAuthenticate, type SocketData } from "./middlewares/socketAuthenticate.js";
import { initSocketService, joinSocketRooms } from "./services/socket.service.js";
import {
  registerSupportSocket,
  type ClientToServerEvents,
} from "./services/supportSocket.service.js";

exitOnUncaughtErrors();

// Create HTTP server and Socket.IO server
const httpServer = createServer(app);
const io = new Server<
  ClientToServerEvents,
  Record<string, never>,
  Record<string, never>,
  SocketData
>(httpServer);
const socketLogger = createLogger("socket");
const appLogger = createLogger("app");

io.use(socketAuthenticate);

// Handle Socket.IO connections — every socket that reaches here has already been authenticated by
// socketAuthenticate above, so socket.data is populated. Each account gets one room (see socket.service.ts's
// emitToUser), and admins also join the desks they can read, joined here rather than in the middleware
// so auth and room-membership stay separate concerns.
io.on("connection", async (socket) => {
  const { userId, userType, role } = socket.data;
  try {
    await joinSocketRooms(socket);
  } catch (err) {
    socketLogger.error({ err, userId }, "Failed to join socket rooms");
    socket.disconnect(true);
    return;
  }
  registerSupportSocket(socket);
  socketLogger.info({ socketId: socket.id, userId, userType, role }, "Socket connected");

  socket.on("disconnect", (reason) => {
    socketLogger.info({ socketId: socket.id, userId, reason }, "Socket disconnected");
  });
});

initSocketService(io);

// The background jobs (src/crons) run in here unless they have a container of their own (src/cron.ts).
if (process.env.RUN_CRONS !== "false") runCronJobsUntilStopped();

const PORT = Number(process.env.PORT) || 3000;

httpServer.listen(PORT, () => {
  appLogger.info(`Server listening on port http://localhost:${PORT}`);
});
