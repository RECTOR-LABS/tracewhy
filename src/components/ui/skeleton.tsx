/* shadcn/ui skeleton (new-york-v4) vendored onto the tracewhy token layer. */
import { cn } from './utils';

function Skeleton({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="skeleton"
      className={cn('animate-pulse rounded-md bg-bg-emphasis', className)}
      {...props}
    />
  );
}

export { Skeleton };
