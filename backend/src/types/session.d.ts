declare namespace Express {
  interface User {
    id?: string;
    githubId: string | null;
    username: string;
    email?: string | null;
    displayName: string | null;
    avatarUrl: string | null;
    profileUrl: string | null;
    role?: string | null;
    permissions?: string[];
  }
}
