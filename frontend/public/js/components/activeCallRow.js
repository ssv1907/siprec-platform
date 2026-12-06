// frontend/public/js/components/activeCallRow.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Vue 3 row component (`ActiveCallRow`, `#tpl-active-call-row`) for live ongoing calls.
 * Renders real-time call elapsed duration, caller (`near_end`) and callee (`far_end`)
 * participant cards, conference participant lists, and identification badges.
 */

import { computed, defineComponent } from 'vue'
import { t } from '../i18n/index.js'
import { formatDateTime, formatElapsedSince, formatIdentificationBadge } from '../utils/formatters.js'

/** Live active call row component bound to `#tpl-active-call-row`. */
export const activeCallRow = defineComponent({
  name: 'ActiveCallRow',
  template: '#tpl-active-call-row',
  props: {
    call: {
      type: Object,
      required: true,
    },
    nowMs: {
      type: Number,
      required: true,
    },
  },
  setup(props) {
    const formattedStartTime = computed(() => formatDateTime(props.call.started_at))

    const liveDuration = computed(() => formatElapsedSince(props.call.started_at, props.nowMs))

    const participantsList = computed(() => {
      return Array.isArray(props.call.participants) ? props.call.participants : []
    })

    const callerInfo = computed(() => {
      const caller = participantsList.value.find((p) => p.channelRole === 'near_end') || participantsList.value.at(0) || null
      const dn = props.call.caller_dn || t('Unknown number')
      if (!caller) {
        return {
          name: dn,
          meta: '',
          badge: t('Unidentified'),
        }
      }
      const metaParts = [dn, caller.deviceName].filter(Boolean)
      return {
        name: caller.displayName || dn,
        meta: metaParts.join(' · '),
        badge: formatIdentificationBadge(caller).text,
      }
    })

    const calleeInfo = computed(() => {
      const callee = participantsList.value.find((p) => p.channelRole === 'far_end') || (participantsList.value.length > 1 ? participantsList.value.at(1) : null)
      const dn = props.call.callee_dn || t('Unknown number')
      if (!callee) {
        return {
          name: dn,
          meta: '',
          badge: t('Unidentified'),
        }
      }
      const metaParts = [dn, callee.deviceName].filter(Boolean)
      return {
        name: callee.displayName || dn,
        meta: metaParts.join(' · '),
        badge: formatIdentificationBadge(callee).text,
      }
    })

    const conferenceParticipants = computed(() => participantsList.value)

    /** Formats a participant's identification badge label (`SIPREC`, `CMS`, `Biometrics`, etc.). */
    function formatBadge(/** @type {any} */ participant) {
      return formatIdentificationBadge(participant).text
    }

    return {
      formattedStartTime,
      liveDuration,
      callerInfo,
      calleeInfo,
      conferenceParticipants,
      formatBadge,
    }
  },
})
