import type { AppEnvironment } from '../../shared/contracts/health';
import type { AccountsRepository } from './accounts/repository';
import type { VideoBindings } from './video-poc/config';

export type AppEnv = {
  Bindings: VideoBindings & {
    APP_ENV: AppEnvironment;
    WORKER_VERSION?: { id: string; tag?: string };
  };
  Variables: { requestId: string; requestStarted: number; accounts: AccountsRepository };
};
