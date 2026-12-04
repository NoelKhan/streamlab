import type { User } from '../auth/sessions.js';

export type Visibility = 'private' | 'unlisted' | 'public';
export type VideoStatus = 'draft' | 'uploaded' | 'processing' | 'ready' | 'failed';

export interface Viewable {
  owner_id: string;
  status: VideoStatus;
  visibility: Visibility;
}

/**
 * Owner and admin always; everyone else (signed in or not) only a ready video that is public
 * or unlisted. Callers answer 404, never 403, when this is false so private ids do not leak.
 */
export function canView(video: Viewable, user: User | null): boolean {
  if (user && (user.role === 'admin' || user.id === video.owner_id)) return true;
  return (
    video.status === 'ready' && (video.visibility === 'public' || video.visibility === 'unlisted')
  );
}
