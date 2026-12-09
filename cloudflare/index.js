import { DurableObject } from 'cloudflare:workers';
import app from './app.js';
import { GameRoomController } from './gameRoom.js';
import { JobBrokerController } from './jobBroker.js';
import { TrafficLimitsController } from './trafficLimits.js';
import { createCloudJobHandlers, serveCloudAudio } from './jobHandlers.js';

export class GameRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.room = new GameRoomController(ctx, env);
  }

  fetch(request) { return this.room.fetch(request); }
  alarm() { return this.room.alarm(); }
  webSocketMessage(ws, message) { return this.room.webSocketMessage(ws, message); }
  webSocketClose(ws) { return this.room.webSocketClose(ws); }
  webSocketError(ws) { return this.room.webSocketError(ws); }
}

export class JobBroker extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const handlers = env.CAPTURE_QUEST_RUNTIME === 'cloud' && env.ARCHIVE &&
      env.IMAGES && env.OPENROUTER_API_KEY ? createCloudJobHandlers(env) : null;
    this.broker = new JobBrokerController(ctx, env, handlers);
  }

  fetch(request) { return this.broker.fetch(request); }
  alarm() { return this.broker.alarm(); }
}

export class TrafficLimits extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.limits = new TrafficLimitsController(ctx);
  }

  fetch(request) { return this.limits.fetch(request); }
  alarm() { return this.limits.alarm(); }
}

export default {
  fetch(request, env) {
    const serveAudio = env.CAPTURE_QUEST_RUNTIME === 'cloud' ? serveCloudAudio : undefined;
    return app.fetch(request, env, { serveAudio });
  }
};
