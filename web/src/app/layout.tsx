import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { Nav } from '@/components/Nav';
import { AuthProvider } from '@/lib/auth';
import './globals.css';

export const metadata: Metadata = {
  title: 'streamlab',
  description: 'Video on demand and live streaming',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <a href="#main" className="skip">
          Skip to content
        </a>
        <AuthProvider>
          <Nav />
          <main id="main">{children}</main>
        </AuthProvider>
      </body>
    </html>
  );
}
