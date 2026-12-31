'use client';
import Link from 'next/link';
import { RefreshCw } from 'lucide-react';
import { Banner } from '@/components/common/banner';
import { getAttentionItems } from '@/helpers/system-status';
import { useLocalPathname } from '@/app/_hooks/navigation';
import { trpc } from '@/utils/trpc';

const REFETCH_INTERVAL_MS = 5 * 60 * 1000;

export const SystemStatusBanner: React.FC = () => {
	const pathname = useLocalPathname();
	const isHidden = pathname.startsWith('/system-status') || pathname.startsWith('/wizard');
	const status = trpc.systemStatus.useQuery(undefined, {
		enabled: !isHidden,
		refetchInterval: REFETCH_INTERVAL_MS,
		staleTime: REFETCH_INTERVAL_MS,
		// Don't hold back the page's own queries while Moonraker is slow to answer.
		trpc: { context: { skipBatch: true } },
	});
	const items = status.data ? getAttentionItems(status.data) : [];
	if (isHidden || items.length === 0) {
		return null;
	}
	return (
		<div className="mx-auto max-w-7xl px-4 pt-6">
			<Banner color="sky" Icon={RefreshCw} title="Your printer needs an update">
				{items.join(' ')}{' '}
				<Link href="/system-status" className="font-semibold underline">
					View system status
				</Link>
			</Banner>
		</div>
	);
};
