import type { ProjectRole } from '@shipit/shared';

export interface AuthContext {
  userId: string;
  email: string;
}

export interface ProjectAuthContext {
  projectId: string;
  membershipId: string;
  role: ProjectRole;
}

declare global {
  namespace Express {
    interface Request {
      requestId: string;
      auth?: AuthContext;
      projectAuth?: ProjectAuthContext;
    }
  }
}

export {};
