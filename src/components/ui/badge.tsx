/* shadcn/ui badge (new-york-v4) vendored onto the tracewhy token layer. */
import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';

import { cn } from './utils';

const badgeVariants = cva(
  'inline-flex w-fit shrink-0 items-center justify-center gap-1 overflow-hidden whitespace-nowrap rounded-md border border-border-default px-2 py-0.5 font-mono text-2xs font-medium text-content-default',
  {
    variants: {
      variant: {
        default: 'bg-bg-muted',
        secondary: 'bg-bg-emphasis',
        success: 'border-transparent bg-success-emphasis-bg text-success-emphasis-content',
        info: 'border-transparent bg-info-emphasis-bg text-info-emphasis-content',
        warning: 'border-transparent bg-warning-emphasis-bg text-warning-emphasis-content',
        error: 'border-transparent bg-error-strong-bg text-error-strong-content',
        replay: 'border-transparent bg-replay text-bg-default',
        outline: 'bg-transparent',
      },
    },
    defaultVariants: { variant: 'default' },
  },
);

function Badge({
  className,
  variant,
  asChild = false,
  ...props
}: React.ComponentProps<'span'> & VariantProps<typeof badgeVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot : 'span';
  return <Comp data-slot="badge" className={cn(badgeVariants({ variant }), className)} {...props} />;
}

export { Badge, badgeVariants };
