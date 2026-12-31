import { headers } from 'next/headers';
import type { Metadata } from 'next';

export const metadata: Metadata = { title: 'System Status' };

export default function SystemStatusLayout({ children }: { children: React.ReactNode }) {
	// Reading the headers makes this a dynamic route, like the other pages.
	headers().get('x-configurator');
	return <main className="py-10">{children}</main>;
}
