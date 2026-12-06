// tools/audit/cucm-schema.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Reference Cisco Unified Communications Manager (CUCM 15) Informix database schema
 * (`tools/audit/cucm-schema.js`) used by the static SQL auditor to validate table and column names
 * in CUCM AXL read queries.
 */

/**
 * Builds a normalized (`lowercase` table name -> `Set<string>` of `lowercase` column names) map
 * representing the supported CUCM Informix tables and columns.
 *
 * @returns {Map<string, Set<string>>}
 */
function loadCucmInformixSchema() {
  const rawTables = {
    device: ['pkid', 'name', 'description', 'tkmodel', 'tkproduct', 'tkclass', 'fkdevicepool', 'fkenduser', 'fkcallingsearchspace', 'fksipprofile', 'fkcommonphoneconfig', 'fkphonetemplate', 'fksecurityprofile', 'allowhotelingflag', 'isactive', 'enableextensionmobility', 'builtinbridge', 'tkbuiltinbridge'],
    devicenumplanmap: ['pkid', 'fkdevice', 'fknumplan', 'numplanindex', 'display', 'displayascii', 'label', 'e164mask', 'fkrecordingprofile', 'tkrecordingflag', 'tkrecordingmediasource', 'tkpreferredmediasource', 'maxnumcalls', 'busytrigger'],
    recordingdynamic: ['pkid', 'fkdevicenumplanmap', 'tkrecordingflag', 'recordingflag', 'lastmodified'],
    numplan: ['pkid', 'dnorpattern', 'description', 'fkroutepartition', 'tkpatternusage', 'alertingname', 'alertingnameascii', 'iscallable', 'fkcallingsearchspace_sharedlineappear'],
    routepartition: ['pkid', 'name', 'description', 'fktimeperiod'],
    enduser: ['pkid', 'userid', 'firstname', 'middlename', 'lastname', 'displayname', 'mailid', 'telephonenumber', 'department', 'title', 'status', 'fkdirectorypluginconfig', 'uniqueid'],
    enduserdevicemap: ['pkid', 'fkenduser', 'fkdevice', 'tkuserassociation'],
    recordingprofile: ['pkid', 'name', 'description', 'fkrecordingcss', 'recordingdestination'],
    typeproduct: ['enum', 'name', 'moniker', 'tkmodel'],
    typemodel: ['enum', 'name', 'moniker', 'tkclass'],
    devicepool: ['pkid', 'name', 'fkregion', 'fkdatetimesetting', 'fkcallmanagergroup'],
    typerecordingflag: ['enum', 'name', 'moniker'],
    typerecordingmediasource: ['enum', 'name', 'moniker'],
  }

  /** @type {Map<string, Set<string>>} */
  const schema = new Map()
  for (const [tableName, cols] of Object.entries(rawTables)) {
    schema.set(tableName.toLowerCase(), new Set(cols.map((c) => c.toLowerCase())))
  }

  return schema
}

module.exports = { loadCucmInformixSchema }
