// backend/modules/employees/cucmReadQueries.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Informix SQL query builders for reading end users, SIP phones/softphones,
 * device model audit counts, and recording profiles from Cisco Unified Communications Manager (CUCM) via AXL.
 */

// Whitelist of Cisco IP Phone and Jabber/Webex softphone model prefixes eligible for SIPREC recording
const SUPPORTED_MODEL_FILTER = `
  (
    tm.name LIKE 'Cisco 68%'
    OR tm.name LIKE 'Cisco 69%'
    OR tm.name LIKE 'Cisco 78%'
    OR tm.name LIKE 'Cisco 79%'
    OR tm.name LIKE 'Cisco 88%'
    OR tm.name LIKE 'Cisco 89%'
    OR tm.name LIKE 'Cisco 98%'
    OR tm.name LIKE 'Cisco 99%'
    OR tm.name LIKE 'Cisco Unified Client Services Framework%'
    OR tm.name LIKE 'Cisco Dual Mode for iPhone%'
    OR tm.name LIKE 'Cisco Dual Mode for Android%'
    OR tm.name LIKE 'Cisco Jabber for Tablet%'
    OR tm.name LIKE 'Cisco Spark Remote Device%'
    OR tm.name LIKE 'Cisco Webex%'
  )
`

/**
 * Builds the Informix SQL query selecting active CUCM end users (`u.status = 1`),
 * their assigned phone/softphone devices (`d.tkclass = 1`), directory numbers, and current recording settings.
 *
 * @returns {string} Informix SQL statement.
 */
export function buildUsersEndpointsSql() {
  return `
    SELECT
      u.userid                                                            AS cucm_userid,
      TRIM(NVL(u.firstname, '') || ' ' || NVL(u.lastname, ''))            AS full_name,
      u.department                                                        AS department,
      u.mailid                                                            AS email,
      d.pkid                                                              AS device_pkid,
      d.name                                                              AS device_name,
      d.description                                                       AS device_description,
      tm.name                                                             AS device_model,
      dmap.pkid                                                           AS line_map_pkid,
      dmap.numplanindex                                                   AS line_index,
      n.dnorpattern                                                       AS dn,
      NVL(rd.tkrecordingflag, 0)                                          AS rec_flag,
      dmap.fkrecordingprofile                                             AS rec_profile_uuid,
      rp.name                                                             AS rec_profile_name,
      NVL(dmap.tkpreferredmediasource, 0)                                 AS rec_media_source
    FROM enduser u
    INNER JOIN enduserdevicemap edm ON edm.fkenduser = u.pkid
    INNER JOIN device d ON d.pkid = edm.fkdevice
    INNER JOIN typemodel tm ON tm.enum = d.tkmodel
    INNER JOIN devicenumplanmap dmap ON dmap.fkdevice = d.pkid
    INNER JOIN numplan n ON n.pkid = dmap.fknumplan
    LEFT JOIN recordingprofile rp ON rp.pkid = dmap.fkrecordingprofile
    LEFT JOIN recordingdynamic rd ON rd.fkdevicenumplanmap = dmap.pkid
    WHERE u.status = 1
      AND d.tkclass = 1
      AND ${SUPPORTED_MODEL_FILTER}
    ORDER BY u.userid, d.name, dmap.numplanindex
  `
}

/**
 * Builds an Informix SQL audit query grouping all active-user phone models into `'included'` vs `'excluded'`
 * buckets based on `SUPPORTED_MODEL_FILTER`, with device and line counts.
 *
 * @returns {string} Informix SQL statement.
 */
export function buildModelsAuditSql() {
  return `
    SELECT
      tm.name                 AS model_name,
      CASE
        WHEN ${SUPPORTED_MODEL_FILTER} THEN 'included'
        ELSE 'excluded'
      END                     AS filter_status,
      COUNT(DISTINCT d.pkid)  AS devices_cnt,
      COUNT(dmap.pkid)        AS lines_cnt
    FROM enduser u
    INNER JOIN enduserdevicemap edm ON edm.fkenduser = u.pkid
    INNER JOIN device d ON d.pkid = edm.fkdevice
    INNER JOIN typemodel tm ON tm.enum = d.tkmodel
    LEFT JOIN devicenumplanmap dmap ON dmap.fkdevice = d.pkid
    WHERE u.status = 1
      AND d.tkclass = 1
    GROUP BY tm.name, filter_status
    ORDER BY filter_status ASC, devices_cnt DESC, tm.name ASC
  `
}

/**
 * Builds the Informix SQL query listing all configured CUCM Recording Profiles (`uuid`, `name`).
 *
 * @returns {string} Informix SQL statement.
 */
export function buildRecordingProfilesSql() {
  return `
    SELECT pkid AS uuid, name
    FROM recordingprofile
    ORDER BY name
  `
}
