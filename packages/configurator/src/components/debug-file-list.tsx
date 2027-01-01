'use client';
import { FileClock, FileCode, FileJson } from 'lucide-react';
import { AnimatedContainer } from '@/components/common/animated-container';
import { ErrorMessage } from '@/components/common/error-message';
import { Spinner } from '@/components/common/spinner';
import { formatBytes } from '@/helpers/util';
import { trpc } from '@/utils/trpc';

const iconClass = 'h-4 w-4 flex-shrink-0 text-zinc-100/40';

/**
 * The files in the debug zip, for use as the content of its dialog.
 *
 * A component of its own, so that it only loads when the dialog opens. It doesn't use a suspense query,
 * because a failed one would replace the whole page, including the error page this is used on.
 */
export const DebugFileList: React.FC = () => {
	const files = trpc.debugFileList.useQuery();
	return (
		<AnimatedContainer>
			<h3 className="mb-1 font-medium tracking-tight">The following files will be zipped</h3>
			{files.isLoading && <Spinner />}
			{files.isError && <ErrorMessage>Could not load the list of files: {files.error.message}</ErrorMessage>}
			<ul className="grid gap-2 pb-2 text-muted-foreground">
				{files.data?.map((file) => (
					<li key={file.path} className="flex items-center gap-2 text-sm">
						{(file.name.endsWith('.log') || file.name.split('.').slice(-2)[0] === 'log') && (
							<FileClock className={iconClass} aria-hidden="true" />
						)}
						{file.name.endsWith('.cfg') && <FileCode className={iconClass} aria-hidden="true" />}
						{file.name.endsWith('.json') && <FileJson className={iconClass} aria-hidden="true" />}
						<span>
							{file.orgPath.replace('/home/pi', '~')} ({formatBytes(file.size)})
						</span>
					</li>
				))}
			</ul>
		</AnimatedContainer>
	);
};
