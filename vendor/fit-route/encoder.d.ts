// SPDX-License-Identifier: AGPL-3.0-or-later
export class FITEncoder {
  writeFileId(fields: {type:'course';time_created:number}):void
  writeCourse(fields: {name:string}):void
  writeLap(fields: Record<string,number>):void
  writeEvent(fields: {timestamp:number;event:'timer';event_type:'start'|'stop_disable_all';event_group:number}):void
  writeRecord(fields: Record<string,number|undefined>):void
  readonly blob: Blob
}
