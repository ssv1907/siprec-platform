// frontend/globals.d.ts
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Ambient TypeScript declarations for `checkJs` validation across the browser frontend:
 * exposes Safari's legacy `window.webkitAudioContext` constructor and provides lightweight ESM module
 * stubs for CDN-loaded `vue` and `vue-router` imports.
 */

interface Window {
  /** Legacy WebKit AudioContext fallback for older Safari versions. */
  webkitAudioContext?: typeof AudioContext
}

declare module 'vue' {
  export function defineComponent(options: any): any
  export function createApp(rootComponent: any, rootProps?: any): any
  export function ref<T = any>(value?: T): { value: T }
  export function reactive<T extends object>(target: T): T
  export function computed<T = any>(getter: any): { readonly value: T }
  export function watch(source: any, cb: any, options?: any): () => void
  export function watchEffect(effect: any, options?: any): () => void
  export function onMounted(hook: () => any): void
  export function onUnmounted(hook: () => any): void
  export function onBeforeUnmount(hook: () => any): void
  export function nextTick(fn?: () => void): Promise<void>
  export function provide(key: any, value: any): void
  export function inject<T = any>(key: any, defaultValue?: T): T
}

declare module 'vue-router' {
  export function createRouter(options: any): any
  export function createWebHashHistory(base?: string): any
  export function createWebHistory(base?: string): any
  export function useRouter(): any
  export function useRoute(): any
}
