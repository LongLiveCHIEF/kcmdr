import React from 'react';
import { Wizard } from '@/app/wizard/wizard';
import { headers } from 'next/headers';
import { NoSSR } from '@/components/common/no-ssr';

// `app/page.tsx` is the UI for the `/` URL
export default function Page() {
	// Stupid hack to make this a dynamic component. Too much Next.js magic.
	headers().get('x-configurator');
	return (
		<NoSSR>
			<Wizard />
		</NoSSR>
	);
}
