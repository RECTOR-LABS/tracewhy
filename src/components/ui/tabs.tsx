/* shadcn/ui tabs (new-york-v4) vendored onto the tracewhy token layer. */
import * as TabsPrimitive from '@radix-ui/react-tabs';

import { cn } from './utils';

const Tabs = TabsPrimitive.Root;

function TabsList({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.List>) {
  return (
    <TabsPrimitive.List
      data-slot="tabs-list"
      className={cn('inline-flex h-8 w-fit items-center justify-center rounded-md bg-bg-muted p-0.5', className)}
      {...props}
    />
  );
}

function TabsTrigger({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.Trigger>) {
  return (
    <TabsPrimitive.Trigger
      data-slot="tabs-trigger"
      className={cn(
        'inline-flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-sm px-2 py-1 text-xs font-medium text-content-muted transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-emphasis disabled:pointer-events-none data-[state=active]:bg-bg-inverted data-[state=active]:text-content-inverted',
        className,
      )}
      {...props}
    />
  );
}

function TabsContent({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.Content>) {
  return (
    <TabsPrimitive.Content
      data-slot="tabs-content"
      className={cn('flex-1 outline-none', className)}
      {...props}
    />
  );
}

export { Tabs, TabsContent, TabsList, TabsTrigger };
