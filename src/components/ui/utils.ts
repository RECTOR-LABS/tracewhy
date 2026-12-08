import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

/** shadcn/ui class merge helper (new-york-v4), vendored for the island register. */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
