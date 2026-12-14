// frontend/public/js/components/uiPrimitives.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Shared global Vue 3 UI primitive components registered in `app.js`:
 * - `AlertBanner`: Dismissible success/error notification callout.
 * - `SseStatusBadge`: Real-time Server-Sent Events connection status indicator.
 * - `TablePagination`: Page-windowed pagination footer (`1 ... N-1 N N+1 ... M`).
 * - `AsrProviderBadge`: Badge distinguishing `'external_gpu'` vs `'local_whisper'` transcription.
 */

import { computed, defineComponent } from 'vue'

/** Dismissible alert banner for success and error feedback messages. */
export const AlertBanner = defineComponent({
  name: 'AlertBanner',
  props: {
    type: { type: String, default: 'error' },
    message: { type: String, default: '' },
    dismissible: { type: Boolean, default: true },
  },
  emits: ['close'],
  template: `
    <div
      v-if="message"
      :class="type === 'success'
        ? 'bg-emerald-50 dark:bg-emerald-950/50 border-emerald-200 dark:border-emerald-800/80 text-emerald-700 dark:text-emerald-200'
        : 'bg-rose-50 dark:bg-rose-950/50 border-rose-200 dark:border-rose-800/80 text-rose-700 dark:text-rose-200'"
      class="p-3.5 rounded-2xl border text-xs flex items-center justify-between gap-3 transition-colors"
    >
      <span>{{ message }}</span>
      <button
        v-if="dismissible"
        type="button"
        @click="$emit('close')"
        :class="type === 'success'
          ? 'text-emerald-500 dark:text-emerald-300 hover:text-emerald-800 dark:hover:text-white'
          : 'text-rose-500 dark:text-rose-300 hover:text-rose-800 dark:hover:text-white'"
        class="font-bold cursor-pointer shrink-0"
      >&times;</button>
    </div>
  `,
})

/** Live Server-Sent Events (SSE) connection status pill. */
export const SseStatusBadge = defineComponent({
  name: 'SseStatusBadge',
  props: {
    connected: { type: Boolean, default: false },
  },
  template: `
    <span
      :title="connected ? $t('Real-time event stream (SSE) active') : $t('Reconnecting to server...')"
      class="h-8 inline-flex items-center gap-1.5 px-3 rounded-lg bg-slate-200/70 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-300/60 dark:border-slate-700 text-xs whitespace-nowrap"
    >
      <span class="w-2 h-2 rounded-full" :class="connected ? 'bg-emerald-500 ring-4 ring-emerald-200 dark:ring-emerald-500/20' : 'bg-amber-500 animate-pulse'"></span>
      <span>{{ connected ? $t('Online') : $t('Reconnecting...') }}</span>
    </span>
  `,
})

/** Reusable windowed table pagination teleported into `#footer-pagination` with direct page jumping and Previous/Next buttons. */
export const TablePagination = defineComponent({
  name: 'TablePagination',
  props: {
    total: { type: Number, required: true },
    limit: { type: Number, required: true },
    offset: { type: Number, required: true },
    currentCount: { type: Number, required: true },
    loading: { type: Boolean, default: false },
  },
  emits: ['prev-page', 'next-page', 'go-to-page'],
  setup(props, { emit }) {
    const totalPages = computed(() => Math.max(1, Math.ceil((Number(props.total) || 0) / Math.max(1, Number(props.limit) || 1))))

    const currentPage = computed(() => Math.min(totalPages.value, Math.floor((Number(props.offset) || 0) / Math.max(1, Number(props.limit) || 1)) + 1))

    const visiblePages = computed(() => {
      const totalP = totalPages.value
      const cur = currentPage.value
      if (totalP <= 7) {
        return Array.from({ length: totalP }, (_, i) => i + 1)
      }

      /** @type {Array<number|string>} */
      const pages = []
      pages.push(1)
      if (cur > 3) pages.push('...')
      const start = Math.max(2, cur - 1)
      const end = Math.min(totalP - 1, cur + 1)
      for (let p = start; p <= end; p++) pages.push(p)
      if (cur < totalP - 2) pages.push('...')
      pages.push(totalP)
      return pages
    })

    function selectPage(/** @type {number|string} */ page) {
      if (typeof page !== 'number' || page === currentPage.value || props.loading) return
      emit('go-to-page', page)
    }

    return {
      totalPages,
      currentPage,
      visiblePages,
      selectPage,
    }
  },
  template: `
    <teleport to="#footer-pagination">
      <div v-if="total > limit" class="w-full flex flex-wrap items-center justify-center gap-4 text-xs text-slate-600 dark:text-slate-400">
        <div class="whitespace-nowrap">{{ $t('Showing') }} <strong class="text-slate-900 dark:text-white">{{ offset + 1 }}–{{ Math.min(offset + currentCount, total) }}</strong> {{ $t('of') }} <strong class="text-slate-900 dark:text-white">{{ total }}</strong></div>

        <div class="flex items-center gap-1.5">
          <button
            type="button"
            @click="$emit('prev-page')"
            :disabled="offset === 0 || loading"
            class="h-6 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 font-medium text-slate-700 dark:text-slate-200 disabled:opacity-50 transition-colors cursor-pointer"
          >&larr; {{ $t('Previous') }}</button>

          <div class="flex items-center gap-1">
            <template v-for="(p, idx) in visiblePages" :key="idx">
              <span v-if="p === '...'" class="px-1.5 py-0.5 text-slate-400 select-none">…</span>
              <button
                v-else
                type="button"
                @click="selectPage(p)"
                :disabled="loading"
                :class="p === currentPage
                  ? 'bg-blue-600 text-white border-blue-600 font-semibold shadow-xs'
                  : 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700 font-medium text-xs transition-colors cursor-pointer disabled:opacity-50'"
                class="min-w-[26px] h-6 px-1.5 rounded-md border text-xs transition-colors cursor-pointer disabled:opacity-50"
              >{{ p }}</button>
            </template>
          </div>

          <button
            type="button"
            @click="$emit('next-page')"
            :disabled="offset + limit >= total || loading"
            class="h-6 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 font-medium text-slate-700 dark:text-slate-200 disabled:opacity-50 transition-colors cursor-pointer"
          >{{ $t('Next') }} &rarr;</button>
        </div>
      </div>
    </teleport>
  `,
})

/** Badge indicating whether a call was transcribed by the external GPU cluster or local Whisper. */
export const AsrProviderBadge = defineComponent({
  name: 'AsrProviderBadge',
  props: {
    provider: { type: String, default: '' },
  },
  template: `
    <span
      v-if="provider === 'external_gpu' || provider === 'local_whisper'"
      :class="provider === 'external_gpu'
        ? 'bg-purple-50 text-purple-700 border-purple-200/80 dark:bg-purple-500/10 dark:text-purple-300 dark:border-purple-500/30'
        : 'bg-emerald-50 text-emerald-700 border-emerald-200/80 dark:bg-emerald-500/10 dark:text-emerald-300 dark:border-emerald-500/30'"
      class="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg text-[11px] font-medium border"
    >
      <span class="w-1.5 h-1.5 rounded-full" :class="provider === 'external_gpu' ? 'bg-purple-500' : 'bg-emerald-500'"></span>
      <span>{{ provider === 'external_gpu' ? $t('External GPU ASR') : $t('Local Whisper') }}</span>
    </span>
  `,
})
