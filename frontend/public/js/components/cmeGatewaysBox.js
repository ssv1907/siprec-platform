// frontend/public/js/components/cmeGatewaysBox.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Vue 3 Cisco CME / IOS-XE voice gateway dialplan prefix management widget
 * (`CmeGatewaysBox`, `#tpl-cme-gateways-box`).
 */

import { defineComponent, reactive } from 'vue'
import { t } from '../i18n/index.js'

/** CME gateway dialplan prefix table & creation form bound to `#tpl-cme-gateways-box`. */
export const cmeGatewaysBox = defineComponent({
  name: 'CmeGatewaysBox',
  template: '#tpl-cme-gateways-box',
  props: {
    gateways: { type: Array, default: () => [] },
    creating: { type: Boolean, default: false },
    busyGatewayId: { type: [Number, String], default: null },
  },
  emits: ['create-gateway', 'update-gateway', 'delete-gateway'],
  setup(_props, { emit }) {
    const newGateway = reactive({
      gatewayIp: '',
      dialplanPrefix: '',
      extensionLen: 3,
      description: '',
    })

    function submitGateway() {
      const ip = String(newGateway.gatewayIp || '').trim()
      const prefix = String(newGateway.dialplanPrefix || '').trim()
      if (!ip || !prefix) return
      emit('create-gateway', {
        gatewayIp: ip,
        dialplanPrefix: prefix,
        extensionLen: Number(newGateway.extensionLen || 3),
        description: String(newGateway.description || '').trim(),
      })
      newGateway.gatewayIp = ''
      newGateway.dialplanPrefix = ''
      newGateway.extensionLen = 3
      newGateway.description = ''
    }

    function toggleGatewayActive(/** @type {any} */ gw) {
      emit('update-gateway', {
        id: gw.id,
        gatewayIp: gw.gateway_ip,
        dialplanPrefix: gw.dialplan_prefix,
        extensionLen: gw.extension_len,
        description: gw.description || '',
        isActive: !gw.is_active,
      })
    }

    function confirmDelete(/** @type {any} */ gw) {
      if (window.confirm(`${t('Delete CME gateway')} ${gw.gateway_ip}?`)) {
        emit('delete-gateway', { id: gw.id, gatewayIp: gw.gateway_ip })
      }
    }

    return {
      newGateway,
      submitGateway,
      toggleGatewayActive,
      confirmDelete,
    }
  },
})
