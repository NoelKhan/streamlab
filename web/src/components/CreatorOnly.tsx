'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import { useAuth } from '@/lib/auth';

/** Renders children for creators and admins; otherwise explains what to do. */
export function CreatorOnly({ children }: { children: ReactNode }) {
  const { me } = useAuth();
  if (me === undefined) return <p className="notice">Loading...</p>;
  if (me === null) {
    return (
      <p>
        <Link href="/login">Log in</Link> to use the studio.
      </p>
    );
  }
  if (me.role === 'viewer') return <p role="alert">The studio needs a creator account.</p>;
  return <>{children}</>;
}
