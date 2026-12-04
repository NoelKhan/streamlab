'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { api, errorMessage } from '@/lib/api';
import { useAuth } from '@/lib/auth';

export default function SignupPage() {
  const router = useRouter();
  const { refresh } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<'viewer' | 'creator'>('viewer');
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    const { data, error: err } = await api.POST('/api/auth/signup', { body: { email, password, role } });
    if (!data) return setError(errorMessage(err, 'Could not sign up'));
    await refresh();
    router.push(role === 'creator' ? '/studio' : '/');
  }

  return (
    <>
      <h1>Sign up</h1>
      <form className="form" onSubmit={submit}>
        <label>
          Email
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="email" />
        </label>
        <label>
          Password (at least 10 characters)
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            minLength={10}
            autoComplete="new-password"
          />
        </label>
        <fieldset>
          <legend>I want to</legend>
          <label>
            <input type="radio" name="role" checked={role === 'viewer'} onChange={() => setRole('viewer')} /> Watch
            videos
          </label>
          <label>
            <input type="radio" name="role" checked={role === 'creator'} onChange={() => setRole('creator')} /> Upload
            and stream
          </label>
        </fieldset>
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        <button type="submit">Create account</button>
      </form>
      <p>
        Already have an account? <Link href="/login">Log in</Link>
      </p>
    </>
  );
}
