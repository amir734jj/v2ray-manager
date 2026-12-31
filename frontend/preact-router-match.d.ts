import type { ComponentChildren, HTMLAttributes } from 'preact';
import 'preact-router/match';

declare module 'preact-router/match' {
  interface LinkProps extends HTMLAttributes<HTMLAnchorElement> {
    href?: string;
    children?: ComponentChildren;
  }
}
