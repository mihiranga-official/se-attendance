import { Injectable, inject } from '@angular/core';
import { ref, set, get, update, remove, onValue } from 'firebase/database';
import { database } from '../firebase.config';
import { AttendanceRecord } from '../models/user.model';
import { Observable, of, from } from 'rxjs';
import { HolidayService } from './holiday.service';
import { removeUndefined } from '../utils/firebase.utils';



const WORK_START = '08:00';
const WORK_END = '17:00';
const SATURDAY_END = '13:00';

@Injectable({ providedIn: 'root' })
export class AttendanceService {
  private holidaySvc = inject(HolidayService);

  toMinutes(time: string): number {
    if (!time) return 0;
    const [h, m] = time.split(':').map(Number);
    return h * 60 + m;
  }

  private toHours(minutes: number): number {
    return parseFloat((minutes / 60).toFixed(2));
  }

  /**
   * Rule 9: Calculates evening OT minutes between startMin and outMin,
   * strictly excluding 21:00–22:00 (9:00 PM to 10:00 PM) as non-OT (dinner / night break).
   * After 22:00 (10:00 PM), OT resumes.
   */
  calculateEveningOtMinutes(startMin: number, outMin: number): number {
    if (outMin <= startMin) return 0;
    const breakStartMin = 21 * 60; // 21:00 (1260 min)
    const breakEndMin = 22 * 60;   // 22:00 (1320 min)

    // Segment 1: from startMin up to min(outMin, 21:00)
    const beforeBreak = Math.max(0, Math.min(outMin, breakStartMin) - startMin);

    // Segment 2: between 21:00 and 22:00 is NOT OT (0 min)

    // Segment 3: after 22:00 (10:00 PM) resumes OT
    const afterBreak = outMin > breakEndMin ? (outMin - breakEndMin) : 0;

    return beforeBreak + afterBreak;
  }

  /**
   * Rule 9: Calculates overnight morning OT minutes on Day 2 up to 08:00 AM,
   * strictly excluding 07:00–08:00 AM (420 to 480 min) as non-OT (morning break).
   */
  calculateMorningOvernightOtMinutes(outMin: number): number {
    if (outMin <= 0) return 0;
    const morningBreakStart = 7 * 60; // 07:00 (420 min)

    // From 00:00 up to min(outMin, 07:00) is OT
    // Time between 07:00 and 08:00 is NOT OT
    return Math.min(outMin, morningBreakStart);
  }

  getDayType(dateStr: string): 'weekday' | 'saturday' | 'sunday' {
    const day = new Date(dateStr + 'T00:00:00').getDay();
    if (day === 0) return 'sunday';
    if (day === 6) return 'saturday';
    return 'weekday';
  }

  /**
   * Returns all calendar dates (YYYY-MM-DD) from startDate to endDate inclusive.
   */
  getDatesBetween(startDate: string, endDate: string): string[] {
    if (!startDate || !endDate || startDate > endDate) return [];
    const dates: string[] = [];
    const cur = new Date(startDate + 'T00:00:00');
    const end = new Date(endDate + 'T00:00:00');
    while (cur.getTime() <= end.getTime()) {
      const y = cur.getFullYear();
      const m = String(cur.getMonth() + 1).padStart(2, '0');
      const d = String(cur.getDate()).padStart(2, '0');
      dates.push(`${y}-${m}-${d}`);
      cur.setDate(cur.getDate() + 1);
    }
    return dates;
  }

  /**
   * Calculates the attended days for standard working days:
   * - Present full day: 1 day
   * - Half day: 0.5 day
   * - 24-hour / multi-day shift across N days: counts Day 1, all intermediate
   *   working days, and the final checkout day (if staying until 17:00 weekday / 13:00 Sat)
   * - Saturday Covered: 1 day
   * - Absent / no check-in: 0 days
   */
  getAttendedDaysEarned(record: Partial<AttendanceRecord>): number {
    if (!record || record.status === 'absent') return 0;
    if (record.status === 'Saturday Covered') return 1;
    if (!record.checkIn) return 0;

    const day1Date = record.checkInDate || record.date;
    if (!day1Date) return 0;
    const day1Obj = new Date(day1Date + 'T00:00:00');
    const day1DayOfWeek = day1Obj.getDay();
    const isDay1Sunday = day1DayOfWeek === 0;
    const isDay1Holiday = this.holidaySvc.isHoliday(day1Date);

    const is24h = !!(record.checkInDate && record.checkOutDate && record.checkInDate < record.checkOutDate);

    if (is24h) {
      const dates = this.getDatesBetween(record.checkInDate!, record.checkOutDate!);
      let days = 0;

      // Day 1 (check-in date)
      if (!isDay1Sunday && !isDay1Holiday) {
        days += 1;
      }

      // All intermediate days (e.g. Day 2 in a 3-day shift, Day 2..N-1 in any multi-day shift)
      for (let i = 1; i < dates.length - 1; i++) {
        const midDate = dates[i];
        const midDayOfWeek = new Date(midDate + 'T00:00:00').getDay();
        const isMidSun = midDayOfWeek === 0;
        const isMidHol = this.holidaySvc.isHoliday(midDate);
        if (!isMidSun && !isMidHol) {
          days += 1;
        }
      }

      // Final checkout day
      if (record.checkOutDate && record.checkOut && dates.length > 1) {
        const lastDate = dates[dates.length - 1];
        const lastObj = new Date(lastDate + 'T00:00:00');
        const isLastSunday = lastObj.getDay() === 0;
        const isLastHoliday = this.holidaySvc.isHoliday(lastDate);
        if (!isLastSunday && !isLastHoliday) {
          const isLastSat = lastObj.getDay() === 6;
          const threshold = isLastSat ? this.toMinutes(SATURDAY_END) : this.toMinutes(WORK_END);
          const outMin = this.toMinutes(record.checkOut);
          // If user leaves before 5 PM (or 1 PM on Sat) on final day, ONLY the final day is lost
          if (outMin >= threshold) {
            days += 1;
          }
        }
      }
      return days;
    }

    // Rule 3: Sundays and Admin Public Holidays are excluded from regular working days
    if (isDay1Sunday || isDay1Holiday) return 0;

    // Late arrival on Saturday loses the full day & bonus (only working hours counted)
    if (day1DayOfWeek === 6) {
      const startMin = record.isPostOvernightShift ? this.toMinutes('09:00') : this.toMinutes(WORK_START);
      const inMin = this.toMinutes(record.checkIn);
      if (inMin > startMin) return 0;
      if (record.checkOut && this.toMinutes(record.checkOut) < this.toMinutes(SATURDAY_END)) return 0;
    }

    if (record.actualStatus === 'Half Day' || record.status === 'half-day') {
      return 0.5;
    }
    if (record.actualStatus === 'Incomplete' && record.checkOut) {
      return 0;
    }

    return 1;
  }

  /**
   * Calculates the exact number of full working days earned for an attendance record:
   * Business Rules:
   * 1. Must check in on or before 08:00 AM (inMin <= 480). Late arrivals do not count as a day.
   * 2. Regular Weekdays (Mon-Fri): Must check out at or after 17:00 (5:00 PM, outMin >= 1020).
   * 3. Regular Saturdays: Must check out at or after 13:00 (1:00 PM, outMin >= 780).
   * 4. Sundays & Admin Holidays: Excluded from regular working day counts (all hours are OT).
   * 5. 24-Hour / Multi-Day Shifts (any span of 2, 3, or more days):
   *    - First Day: Earns 1 full day IF check-in was on or before 08:00 AM (and not Sunday/Holiday).
   *    - Intermediate Days: Each non-Sunday/non-Holiday day in between earns 1 full day.
   *    - Final Day: Earns 1 full day ONLY IF check-out on final day is at or after 17:00
   *      (or 13:00 if final day is Saturday). If left earlier, ONLY the final day is lost!
   * 6. Strictly NO fractional / half days. Only full days count!
   */
  getFullDaysEarned(record: Partial<AttendanceRecord>): number {
    if (!record || record.status === 'absent') return 0;
    if (record.status === 'Saturday Covered') return 1;
    if (!record.checkIn) return 0;

    const inMin = this.toMinutes(record.checkIn);
    // Post-overnight rest feature: If user worked an overnight shift ending early morning on this day,
    // allowed arrival is on or before 09:00 AM (540 min). Otherwise standard 08:00 AM (480 min).
    const startMin = record.isPostOvernightShift ? this.toMinutes('09:00') : this.toMinutes(WORK_START);

    // Day 1: Must arrive on or before startMin (Rule 1 & 2)
    const day1OnTime = inMin <= startMin;

    const day1Date = record.checkInDate || record.date;
    if (!day1Date) return 0;

    const day1Obj = new Date(day1Date + 'T00:00:00');
    const day1DayOfWeek = day1Obj.getDay();
    const isDay1Sunday = day1DayOfWeek === 0;
    const isDay1Holiday = this.holidaySvc.isHoliday(day1Date);

    const is24h = !!(record.checkInDate && record.checkOutDate && record.checkInDate < record.checkOutDate);

    if (!is24h) {
      if (!record.checkOut) return 0;

      // Worked Sundays & Holidays count toward bonus ONLY if arrived on/before 08:00 and left on/after 17:00
      if (isDay1Sunday || isDay1Holiday) {
        return day1OnTime && this.toMinutes(record.checkOut) >= this.toMinutes(WORK_END) ? 1 : 0;
      }

      if (!day1OnTime) return 0; // Late arrival does NOT earn a full day

      const outMin = this.toMinutes(record.checkOut);
      if (day1DayOfWeek === 6) {
        // Rule 2 & 7: Saturday must checkout at or after 13:00 (1:00 PM)
        return outMin >= this.toMinutes(SATURDAY_END) ? 1 : 0;
      } else {
        // Rule 1, 6 & 8: Weekday must checkout at or after 17:00 (5:00 PM)
        return outMin >= this.toMinutes(WORK_END) ? 1 : 0;
      }
    } else {
      // Rule 4: Multi-Day 24-Hour Shift across any number of calendar days (2, 3, ...)
      const dates = this.getDatesBetween(record.checkInDate!, record.checkOutDate!);
      let daysEarned = 0;

      // First day: Earns 1 full day if arrived on time (<= 08:00) — includes Sundays & Holidays
      if (day1OnTime) {
        daysEarned += 1;
      }

      // All intermediate days: each full day in between earns 1 full day (includes Sundays & Holidays)
      for (let i = 1; i < dates.length - 1; i++) {
        daysEarned += 1;
      }

      // Final checkout day:
      if (record.checkOut && record.checkOutDate && dates.length > 1) {
        const lastDate = dates[dates.length - 1];
        const outDateObj = new Date(lastDate + 'T00:00:00');
        const lastDayOfWeek = outDateObj.getDay();
        const isLastHoliday = this.holidaySvc.isHoliday(lastDate);

        const outMin = this.toMinutes(record.checkOut);
        const lastThresholdMin = (!isLastHoliday && lastDayOfWeek === 6)
          ? this.toMinutes(SATURDAY_END)
          : this.toMinutes(WORK_END);

        // Final day earns 1 full day IF staying until 17:00 (or 13:00 on non-holiday Sat) or after!
        if (outMin >= lastThresholdMin) {
          daysEarned += 1;
        }
      }

      return daysEarned;
    }
  }

  calculateHoursAndStatus(record: Partial<AttendanceRecord>): void {
    if (!record.checkIn) {
      record.actualStatus = 'Incomplete';
      return;
    }

    const inMin = this.toMinutes(record.checkIn);
    // Post-overnight rest feature: allows arrival on or before 09:00 AM if following an overnight shift
    const startMin = record.isPostOvernightShift ? this.toMinutes('09:00') : this.toMinutes(WORK_START);
    const checkInDate = record.checkInDate || record.date || '';
    const checkOutDate = record.checkOutDate || record.date || '';
    const dayType = checkInDate ? this.getDayType(checkInDate) : 'weekday';
    const isPublicHoliday = checkInDate ? this.holidaySvc.isHoliday(checkInDate) : false;
    const isSundayOrHoliday = dayType === 'sunday' || isPublicHoliday;

    // 1. Calculate Late Status (Rules 1, 2, 3)
    // Sundays and Admin Public Holidays are not regular working days: late violation does not apply.
    if (!isSundayOrHoliday && inMin > startMin) {
      record.isLate = true;
      record.lateMinutes = inMin - startMin;
      record.lostBonus = true;
      record.lostFullDay = true;
      if (dayType === 'saturday') {
        record.isSaturdayViolation = true;
      }
    } else {
      record.isLate = false;
      record.lateMinutes = 0;
      record.lostBonus = false; // Sundays & Holidays earn bonus if worked 08:00–17:00
      record.lostFullDay = false;
      record.isSaturdayViolation = false;
    }

    // 2. 24H / Multi-Day Shift Setup
    const isMultiDay = !!(checkInDate && checkOutDate && checkInDate < checkOutDate);
    if (record.shiftType === '24h' || record.is24HourShift || isMultiDay) {
      record.is24HourShift = true;
      record.breakfastEligible = true;
      record.nextDayLunchEligible = true;
    } else {
      record.is24HourShift = false;
      record.breakfastEligible = false;
      record.nextDayLunchEligible = false;
    }

    if (!record.checkOut) {
      record.workedHours = 0;
      record.otHours = 0;
      if (isSundayOrHoliday) {
        record.actualStatus = dayType === 'sunday' ? 'Sunday Work' : 'Holiday Work';
      } else {
        record.actualStatus = record.isLate ? 'Late Arrival' : 'Incomplete';
      }
      return;
    }

    // 3. Calculate Worked Hours
    // Cap working hours starting time at 08:00 AM (or 09:00 AM if post-overnight) for early check-ins
    let calcCheckIn = record.checkIn;
    const baseStart = record.isPostOvernightShift ? '09:00' : WORK_START;
    if (calcCheckIn && this.toMinutes(calcCheckIn) < this.toMinutes(baseStart)) {
      calcCheckIn = baseStart;
    }

    const startDt = new Date(`${checkInDate}T${calcCheckIn}`);
    const endDt = new Date(`${checkOutDate}T${record.checkOut}`);
    
    let totalWorked = Math.floor((endDt.getTime() - startDt.getTime()) / (1000 * 60));
    let outMin = this.toMinutes(record.checkOut);
    let otMinutes = 0;
    
    if (totalWorked < 0) totalWorked = 0;

    if (record.is24HourShift) {
      if (checkInDate < checkOutDate) {
        // Generic multi-day 24h / overnight shift across ANY number of calendar days (2, 3, 4, ...)
        const dates = this.getDatesBetween(checkInDate, checkOutDate);
        const firstDate = dates[0];
        const lastDate = dates[dates.length - 1];

        const day1Obj = new Date(firstDate + 'T00:00:00');
        const isDay1Sat = day1Obj.getDay() === 6;
        const isDay1Sun = day1Obj.getDay() === 0;
        const isDay1Hol = this.holidaySvc.isHoliday(firstDate);

        const day1EndStr = isDay1Sat ? SATURDAY_END : WORK_END;
        const day1EndMin = this.toMinutes(day1EndStr);
        const day1RegularWorkMin = isDay1Sat ? (5 * 60) : (8 * 60);

        let regularMinutesTotal = 0;
        let overnightOtMinutes = 0;
        let lastDayOtMinutes = 0;

        // First day regular hours
        if (isDay1Sun || isDay1Hol) {
          overnightOtMinutes += day1RegularWorkMin;
        } else {
          regularMinutesTotal += day1RegularWorkMin;
        }

        // First day evening OT (excludes 21:00–22:00)
        overnightOtMinutes += this.calculateEveningOtMinutes(day1EndMin, 24 * 60);

        // Intermediate full days (00:00–24:00)
        for (let i = 1; i < dates.length - 1; i++) {
          const midDate = dates[i];
          const midObj = new Date(midDate + 'T00:00:00');
          const isMidSat = midObj.getDay() === 6;
          const isMidSun = midObj.getDay() === 0;
          const isMidHol = this.holidaySvc.isHoliday(midDate);
          const midStartMin = this.toMinutes(WORK_START); // 08:00
          const midEndMin = this.toMinutes(isMidSat ? SATURDAY_END : WORK_END);
          const midRegularWorkMin = isMidSat ? (5 * 60) : (8 * 60);

          // Morning overnight OT (00:00–07:00; 07:00–08:00 excluded)
          overnightOtMinutes += this.calculateMorningOvernightOtMinutes(midStartMin);

          if (isMidSun || isMidHol) {
            // Entire day is OT (excluding 21:00–22:00)
            overnightOtMinutes += this.calculateEveningOtMinutes(midStartMin, 24 * 60);
          } else {
            regularMinutesTotal += midRegularWorkMin;
            // Evening OT after standard threshold (excluding 21:00–22:00)
            overnightOtMinutes += this.calculateEveningOtMinutes(midEndMin, 24 * 60);
          }
        }

        // Final checkout day
        const lastObj = new Date(lastDate + 'T00:00:00');
        const isLastSat = lastObj.getDay() === 6;
        const isLastSun = lastObj.getDay() === 0;
        const isLastHol = this.holidaySvc.isHoliday(lastDate);
        const lastStartMin = this.toMinutes(WORK_START); // 08:00
        const lastEndMin = this.toMinutes(isLastSat ? SATURDAY_END : WORK_END);
        const lastRegularWorkMin = isLastSat ? (5 * 60) : (8 * 60);

        if (outMin <= lastStartMin) {
          // Checkout before or at 08:00 on final day
          overnightOtMinutes += this.calculateMorningOvernightOtMinutes(outMin);
          lastDayOtMinutes = 0;
        } else {
          // Worked past 08:00 on final day
          overnightOtMinutes += this.calculateMorningOvernightOtMinutes(lastStartMin); // 7 hours (00:00 to 07:00)

          if (isLastSun || isLastHol) {
            // Final day is Sunday or Holiday -> all hours worked are OT
            lastDayOtMinutes = this.calculateEveningOtMinutes(lastStartMin, outMin);
          } else if (outMin >= lastEndMin) {
            // Stayed until final day threshold or after -> full working day + OT after threshold
            regularMinutesTotal += lastRegularWorkMin;
            lastDayOtMinutes = this.calculateEveningOtMinutes(lastEndMin, outMin);
          } else {
            // Left before 5 PM (or before 1 PM if Sat) on final day:
            // ONLY final day's full day is lost; hours worked show as OT
            lastDayOtMinutes = Math.max(0, outMin - lastStartMin);
          }
        }

        otMinutes = overnightOtMinutes + lastDayOtMinutes;
        totalWorked = regularMinutesTotal + otMinutes;
      } else {
        // Single day marked as 24h
        const endMin = dayType === 'saturday' ? this.toMinutes(SATURDAY_END) : this.toMinutes(WORK_END);
        const regularMinutes = dayType === 'saturday' ? (5 * 60) : (8 * 60);
        if (isSundayOrHoliday) {
          otMinutes = this.calculateEveningOtMinutes(this.toMinutes(WORK_START), outMin);
          totalWorked = otMinutes;
        } else {
          otMinutes = this.calculateEveningOtMinutes(endMin, outMin);
          totalWorked = regularMinutes + otMinutes;
        }
      }
    } else {
      // Standard (Non-24h) Shifts
      if (isSundayOrHoliday) {
        // Rule 3 & 9: Sunday and admin-marked holidays: all hours worked count as OT!
        // Rule 9: 9:00 PM to 10:00 PM (21:00 to 22:00) is NOT OT, after 10:00 PM is OT
        otMinutes = this.calculateEveningOtMinutes(this.toMinutes(calcCheckIn), outMin);
        totalWorked = otMinutes;
      } else if (dayType === 'saturday') {
        // Rule 2, 7 & 9: Saturday after 1:00 PM is OT (Rule 9: 21:00-22:00 is NOT OT)
        const endMin = this.toMinutes(SATURDAY_END);
        otMinutes = this.calculateEveningOtMinutes(endMin, outMin);
        if (outMin < endMin) {
          totalWorked = Math.min(totalWorked, 5 * 60);
        } else if (record.isLate) {
          // Late arrival on Saturday: count only actual worked time (minus 21:00-22:00 break if crossed)
          const actualBeforeEnd = Math.max(0, endMin - this.toMinutes(calcCheckIn));
          totalWorked = actualBeforeEnd + otMinutes;
        } else {
          totalWorked = (5 * 60) + otMinutes;
        }
      } else {
        // Rule 1, 5, 6, 8 & 9: Weekday after 5:00 PM is OT
        // Rule 9: 9:00 PM to 10:00 PM (21:00 to 22:00) is NOT OT, after 10:00 PM is OT
        const endMin = this.toMinutes(WORK_END);
        otMinutes = this.calculateEveningOtMinutes(endMin, outMin);
        if (outMin < endMin) {
          totalWorked = Math.min(totalWorked, 8 * 60);
        } else {
          totalWorked = (8 * 60) + otMinutes;
        }
      }
    }

    record.workedHours = this.toHours(totalWorked);
    record.otHours = this.toHours(otMinutes);

    // 4. Bonus & Status Validation (Rules 1, 2, 3, 4, 6, 7, 8)
    record.bonusDetails = [];
    record.bonusDaysEarned = 0;

    // Day 1 Logic
    const day1IsLate = record.isLate || false;
    let day1Eligible = !day1IsLate;
    let day1Reason = day1IsLate ? 'Late Arrival' : 'Completed';

    if (isPublicHoliday) {
      // Worked Public Holiday: OT always; Bonus if arrived on/before 08:00 and (single-day: left on/after 17:00)
      record.actualStatus = 'Holiday Work';
      const holOnTime = inMin <= startMin;
      const holCompleted = isMultiDay ? holOnTime : (holOnTime && outMin >= this.toMinutes(WORK_END));
      if (holCompleted) {
        day1Eligible = true;
        day1Reason = 'Holiday Work (OT + Bonus)';
      } else {
        day1Eligible = false;
        day1Reason = !holOnTime
          ? 'Holiday Work (OT only - Arrived after 08:00 AM)'
          : `Holiday Work (OT only - Left early at ${record.checkOut} before 17:00)`;
      }
    } else if (dayType === 'sunday') {
      // Worked Sunday: OT always; Bonus only if arrived on/before 08:00 and (single-day: left on/after 17:00)
      record.actualStatus = 'Sunday Work';
      const sunOnTime = inMin <= startMin;
      const sunCompleted = isMultiDay ? sunOnTime : (sunOnTime && outMin >= this.toMinutes(WORK_END));
      if (sunCompleted) {
        day1Eligible = true;
        day1Reason = 'Sunday Work (OT + Bonus)';
      } else {
        day1Eligible = false;
        day1Reason = !sunOnTime
          ? 'Sunday Work (OT only - Arrived after 08:00 AM)'
          : `Sunday Work (OT only - Left early at ${record.checkOut} before 17:00)`;
      }
    } else if (!record.is24HourShift) {
      if (dayType === 'saturday') {
        // Rule 2 & 7: Saturday on or before 8:00 AM to 1:00 PM
        const isCompleted = outMin >= this.toMinutes(SATURDAY_END);
        if (!isCompleted) {
          day1Eligible = false;
          day1Reason = `Left early at ${record.checkOut} (Before 1:00 PM)`;
          record.actualStatus = 'Early Leave';
        } else {
          record.actualStatus = day1IsLate ? 'Late Arrival' : 'Completed';
        }
      } else {
        // Rule 1, 6 & 8: Weekdays (Mon-Fri) on or before 8:00 AM to 5:00 PM
        // Rule 8: 8 AM to 1 PM on weekdays is NOT a full day / bonus day
        const isCompleted = outMin >= this.toMinutes(WORK_END);
        if (!isCompleted) {
          day1Eligible = false;
          day1Reason = `Left early at ${record.checkOut} (Before 5:00 PM)`;
          if (outMin <= this.toMinutes('12:00')) {
            record.actualStatus = 'Incomplete';
          } else {
            record.actualStatus = 'Early Leave';
          }
        } else {
          record.actualStatus = day1IsLate ? 'Late Arrival' : 'Completed';
        }
      }
    } else {
      // 24 Hour Shift Day 1 status (on regular working day)
      record.actualStatus = '24 Hour Shift';
      if (day1IsLate) {
        day1Eligible = false;
        day1Reason = 'Late Arrival';
      } else {
        day1Eligible = true;
        day1Reason = 'Completed';
      }
    }

    record.bonusDetails.push({
      date: checkInDate,
      isEligible: day1Eligible,
      reason: day1Reason
    });
    if (day1Eligible) record.bonusDaysEarned++;

    // Intermediate & Final Days Logic (Generic Multi-Day 24h Shift) (Rule 4)
    if (record.is24HourShift && checkInDate < checkOutDate) {
      const dates = this.getDatesBetween(checkInDate, checkOutDate);

      // All intermediate days (e.g. Day 2 in a 3-day shift, Day 2..N-1 in any multi-day shift)
      for (let i = 1; i < dates.length - 1; i++) {
        const midDate = dates[i];
        const midObj = new Date(midDate + 'T00:00:00');
        const isMidSun = midObj.getDay() === 0;
        const isMidHol = this.holidaySvc.isHoliday(midDate);

        if (isMidHol) {
          record.bonusDetails.push({
            date: midDate,
            isEligible: true,
            reason: 'Holiday Work (OT + Bonus)'
          });
          record.bonusDaysEarned++;
        } else if (isMidSun) {
          record.bonusDetails.push({
            date: midDate,
            isEligible: true,
            reason: 'Sunday Work (OT + Bonus)'
          });
          record.bonusDaysEarned++;
        } else {
          record.bonusDetails.push({
            date: midDate,
            isEligible: true,
            reason: 'Completed'
          });
          record.bonusDaysEarned++;
        }
      }

      // Final checkout day
      const lastDate = dates[dates.length - 1];
      const outDateObj = new Date(lastDate + 'T00:00:00');
      const isLastSat = outDateObj.getDay() === 6;
      const isLastSun = outDateObj.getDay() === 0;
      const isLastHol = this.holidaySvc.isHoliday(lastDate);
      const threshold = (!isLastHol && isLastSat) ? SATURDAY_END : WORK_END;
      const thresholdMin = this.toMinutes(threshold);

      let lastDayEligible = false;
      let lastDayReason = '';

      if (outMin >= thresholdMin) {
        lastDayEligible = true;
        lastDayReason = isLastHol
          ? 'Holiday Work (OT + Bonus)'
          : (isLastSun ? 'Sunday Work (OT + Bonus)' : 'Completed');
      } else if (isLastHol) {
        lastDayEligible = false;
        lastDayReason = `Holiday Work (OT only - Left early at ${record.checkOut} before ${threshold})`;
      } else if (isLastSun) {
        lastDayEligible = false;
        lastDayReason = `Sunday Work (OT only - Left early at ${record.checkOut} before ${threshold})`;
      } else {
        // Left before 5:00 PM on final day (or before 1:00 PM if Sat):
        // ONLY final day's full day is lost, hours only show on OT!
        lastDayEligible = false;
        lastDayReason = `Left early at ${record.checkOut} (Before ${threshold} - Final day full day lost, OT only)`;
      }

      record.bonusDetails.push({
        date: lastDate,
        isEligible: lastDayEligible,
        reason: lastDayReason
      });

      if (lastDayEligible) {
        record.bonusDaysEarned++;
      }

      record.lostFullDay = record.bonusDaysEarned === 0;
    }

    record.lostBonus = record.bonusDaysEarned === 0;
  }

  async saveAttendance(uid: string, record: AttendanceRecord): Promise<void> {
    await this.holidaySvc.ensureLoaded();
    const path = `attendance/${uid}/${record.date}`;

    // Auto-detect post-overnight shift if not already flagged
    if (!record.isPostOvernightShift && record.date) {
      const prevDate = new Date(record.date + 'T00:00:00');
      prevDate.setDate(prevDate.getDate() - 1);
      const prevStr = `${prevDate.getFullYear()}-${String(prevDate.getMonth() + 1).padStart(2, '0')}-${String(prevDate.getDate()).padStart(2, '0')}`;
      const prevSnap = await get(ref(database, `attendance/${uid}/${prevStr}`));
      if (prevSnap.exists()) {
        const prevRec = prevSnap.val() as AttendanceRecord;
        if (prevRec && prevRec.checkOutDate === record.date && prevRec.checkOut) {
          record.isPostOvernightShift = true;
          record.overnightCheckOutTime = prevRec.checkOut;
        }
      }
    }

    this.calculateHoursAndStatus(record);
    await set(ref(database, path), removeUndefined(record));
  }

  async updateAttendance(uid: string, date: string, changes: Partial<AttendanceRecord>): Promise<void> {
    await this.holidaySvc.ensureLoaded();
    const path = `attendance/${uid}/${date}`;
    const snap = await get(ref(database, path));
    if (snap.exists()) {
      const existing = snap.val() as AttendanceRecord;
      const merged = { ...existing, ...changes };
      this.calculateHoursAndStatus(merged);
      await update(ref(database, path), removeUndefined(merged));
    }
  }

  async deleteAttendance(uid: string, date: string): Promise<void> {
    const path = `attendance/${uid}/${date}`;
    await remove(ref(database, path));
  }

  async getAttendanceForMonth(uid: string, year: number, month: number): Promise<AttendanceRecord[]> {
    await this.holidaySvc.ensureLoaded();
    const snap = await get(ref(database, `attendance/${uid}`));
    if (!snap.exists()) return [];
    const all = snap.val() as Record<string, AttendanceRecord>;
    const prefix = `${year}-${String(month).padStart(2, '0')}`;
    const records = Object.values(all).filter(r => r.date.startsWith(prefix));

    // Map of overnight checkout dates -> checkout time
    const overnightEnds = new Map<string, string>();
    Object.values(all).forEach(r => {
      if (r && r.checkOutDate && r.checkOutDate > r.date && r.checkOut) {
        overnightEnds.set(r.checkOutDate, r.checkOut);
      }
    });

    records.forEach(r => {
      if (r && r.checkIn) {
        if (overnightEnds.has(r.date)) {
          r.isPostOvernightShift = true;
          r.overnightCheckOutTime = overnightEnds.get(r.date);
        }
        this.calculateHoursAndStatus(r);
      }
    });
    return records;
  }

  async getAttendanceForYear(uid: string, year: number): Promise<AttendanceRecord[]> {
    await this.holidaySvc.ensureLoaded();
    const snap = await get(ref(database, `attendance/${uid}`));
    if (!snap.exists()) return [];
    const all = snap.val() as Record<string, AttendanceRecord>;
    const prefix = `${year}-`;
    const records = Object.values(all).filter(r => r.date.startsWith(prefix));

    const overnightEnds = new Map<string, string>();
    Object.values(all).forEach(r => {
      if (r && r.checkOutDate && r.checkOutDate > r.date && r.checkOut) {
        overnightEnds.set(r.checkOutDate, r.checkOut);
      }
    });

    records.forEach(r => {
      if (r && r.checkIn) {
        if (overnightEnds.has(r.date)) {
          r.isPostOvernightShift = true;
          r.overnightCheckOutTime = overnightEnds.get(r.date);
        }
        this.calculateHoursAndStatus(r);
      }
    });
    return records;
  }

  async getAttendanceForDate(uid: string, date: string): Promise<AttendanceRecord | null> {
    await this.holidaySvc.ensureLoaded();
    const snap = await get(ref(database, `attendance/${uid}/${date}`));
    if (!snap.exists()) return null;
    const rec = snap.val() as AttendanceRecord;
    if (rec && rec.checkIn) {
      if (!rec.isPostOvernightShift && date && date.length === 10) {
        try {
          const prevDate = new Date(date + 'T00:00:00');
          prevDate.setDate(prevDate.getDate() - 1);
          const prevStr = `${prevDate.getFullYear()}-${String(prevDate.getMonth() + 1).padStart(2, '0')}-${String(prevDate.getDate()).padStart(2, '0')}`;
          const prevSnap = await get(ref(database, `attendance/${uid}/${prevStr}`));
          if (prevSnap.exists()) {
            const prevRec = prevSnap.val() as AttendanceRecord;
            if (prevRec && prevRec.checkOutDate === date && prevRec.checkOut) {
              rec.isPostOvernightShift = true;
              rec.overnightCheckOutTime = prevRec.checkOut;
            }
          }
        } catch (e) {
          // silently continue
        }
      }
      this.calculateHoursAndStatus(rec);
    }
    return rec;
  }

  async getAttendanceForDateRange(uid: string, startDate: string, endDate: string): Promise<AttendanceRecord[]> {
    await this.holidaySvc.ensureLoaded();
    const snap = await get(ref(database, `attendance/${uid}`));
    if (!snap.exists()) return [];
    const all = snap.val() as Record<string, AttendanceRecord>;
    const records = Object.values(all)
      .filter(r => r.date >= startDate && r.date <= endDate)
      .sort((a, b) => a.date.localeCompare(b.date));

    const overnightEnds = new Map<string, string>();
    Object.values(all).forEach(r => {
      if (r && r.checkOutDate && r.checkOutDate > r.date && r.checkOut) {
        overnightEnds.set(r.checkOutDate, r.checkOut);
      }
    });

    records.forEach(r => {
      if (r && r.checkIn) {
        if (overnightEnds.has(r.date)) {
          r.isPostOvernightShift = true;
          r.overnightCheckOutTime = overnightEnds.get(r.date);
        }
        this.calculateHoursAndStatus(r);
      }
    });
    return records;
  }

  async getWorkingDaysBetween(startDate: string, endDate: string): Promise<string[]> {
    await this.holidaySvc.ensureLoaded();
    const days: string[] = [];
    if (startDate > endDate) return days;

    const cur = new Date(startDate + 'T00:00:00');
    const end = new Date(endDate + 'T00:00:00');

    while (cur.getTime() <= end.getTime()) {
      const y = cur.getFullYear();
      const m = String(cur.getMonth() + 1).padStart(2, '0');
      const d = String(cur.getDate()).padStart(2, '0');
      const dateStr = `${y}-${m}-${d}`;

      const dayOfWeek = cur.getDay();
      // Exclude Sundays
      if (dayOfWeek !== 0 && !this.holidaySvc.isHoliday(dateStr)) {
        days.push(dateStr);
      }
      cur.setDate(cur.getDate() + 1);
    }
    return days;
  }

  async getAllAttendanceForMonth(year: number, month: number): Promise<Record<string, AttendanceRecord[]>> {
    const snap = await get(ref(database, 'attendance'));
    if (!snap.exists()) return {};
    const allUsers = snap.val() as Record<string, Record<string, AttendanceRecord>>;
    const prefix = `${year}-${String(month).padStart(2, '0')}`;
    const result: Record<string, AttendanceRecord[]> = {};
    for (const uid in allUsers) {
      result[uid] = Object.values(allUsers[uid]).filter(r => r.date.startsWith(prefix));
    }
    return result;
  }

  async getWorkingDaysInMonth(year: number, month: number): Promise<string[]> {
    await this.holidaySvc.ensureLoaded();
    const days: string[] = [];
    const daysInMonth = new Date(year, month, 0).getDate();
    for (let d = 1; d <= daysInMonth; d++) {
      const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      const day = new Date(dateStr + 'T00:00:00').getDay();
      
      // Exclude Sundays
      if (day === 0) continue;
      
      // Exclude public holidays
      if (this.holidaySvc.isHoliday(dateStr)) continue;
      
      days.push(dateStr);
    }
    return days;
  }

  async checkIn(uid: string): Promise<void> {
    const today = this.getTodayStr();
    const existing = await this.getAttendanceForDate(uid, today);
    if (existing?.checkIn) throw new Error('Already checked in today');

    // Check if an overnight shift ended today
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    const yStr = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, '0')}-${String(yesterday.getDate()).padStart(2, '0')}`;
    const yExisting = await this.getAttendanceForDate(uid, yStr);
    const isPostOvernight = !!(yExisting && yExisting.checkOutDate === today && yExisting.checkOut);

    const now = this.getCurrentTimeStr();
    const record: AttendanceRecord = {
      date: today,
      checkIn: now,
      status: 'present',
      isPostOvernightShift: isPostOvernight
    };
    if (isPostOvernight && yExisting?.checkOut) {
      record.overnightCheckOutTime = yExisting.checkOut;
    }
    await this.saveAttendance(uid, record);
  }

  async checkOut(uid: string): Promise<void> {
    const today = this.getTodayStr();
    let existing = await this.getAttendanceForDate(uid, today);
    let targetDate = today;

    // If no check-in today, check if yesterday has an uncompleted check-in (overnight shift)
    if (!existing?.checkIn) {
      const yesterday = new Date();
      yesterday.setDate(yesterday.getDate() - 1);
      const yStr = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, '0')}-${String(yesterday.getDate()).padStart(2, '0')}`;
      const yExisting = await this.getAttendanceForDate(uid, yStr);
      if (yExisting?.checkIn && !yExisting?.checkOut) {
        existing = yExisting;
        targetDate = yStr;
      }
    }

    if (!existing?.checkIn) throw new Error('Please check in first');
    if (existing?.checkOut) throw new Error('Already checked out today');
    const now = this.getCurrentTimeStr();

    if (targetDate === today && this.toMinutes(now) <= this.toMinutes(existing.checkIn!)) {
      throw new Error('Check-out must be after check-in');
    }

    const updates: Partial<AttendanceRecord> = { checkOut: now };
    if (targetDate !== today) {
      updates.checkInDate = targetDate;
      updates.checkOutDate = today;
      updates.shiftType = '24h';
      updates.is24HourShift = true;
    }

    await this.updateAttendance(uid, targetDate, updates);
  }

  /**
   * Explicitly checks out an overnight shift started yesterday, specifying departure time (e.g. '02:00').
   */
  async checkOutOvernightShift(uid: string, customOutTime?: string): Promise<AttendanceRecord> {
    const today = this.getTodayStr();
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    const yStr = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, '0')}-${String(yesterday.getDate()).padStart(2, '0')}`;
    const yExisting = await this.getAttendanceForDate(uid, yStr);

    if (!yExisting?.checkIn) throw new Error('No active overnight shift found from yesterday');
    if (yExisting?.checkOut) throw new Error('Yesterday shift is already checked out');

    const now = customOutTime || this.getCurrentTimeStr();
    const updates: Partial<AttendanceRecord> = {
      checkOut: now,
      checkInDate: yStr,
      checkOutDate: today,
      shiftType: '24h',
      is24HourShift: true
    };
    await this.updateAttendance(uid, yStr, updates);
    const updated = await this.getAttendanceForDate(uid, yStr);
    return updated!;
  }

  getTodayStr(): string {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  }

  getCurrentTimeStr(): string {
    const now = new Date();
    return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  }

  saveFoodRequest(payload: { name: string; division: string; lunchCategory: string; orderedBy?: string; orderedByUid?: string; isForFriend?: boolean }): Observable<any> {
    const id = `FR-${Date.now()}`;
    const now = new Date();
    const dateTime = now.toISOString();
    
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const month = months[now.getMonth()];
    const day = now.getDate();
    const year = now.getFullYear();
    
    let hours = now.getHours();
    const minutes = String(now.getMinutes()).padStart(2, '0');
    const ampm = hours >= 12 ? 'PM' : 'AM';
    hours = hours % 12;
    hours = hours ? hours : 12;
    const hoursStr = String(hours).padStart(2, '0');
    
    const formattedDateTime = `${month} ${day}, ${year}, ${hoursStr}:${minutes} ${ampm}`;

    const newRequest = removeUndefined({
      id,
      dateTime,
      formattedDateTime,
      ...payload
    });
    const savePromise = set(ref(database, `foodRequests/${id}`), newRequest)
      .then(() => {
        this.saveToLocalStorage(newRequest);
        return newRequest;
      })
      .catch(err => {
        console.warn('Firebase save failed (using localStorage fallback):', err.message);
        this.saveToLocalStorage(newRequest);
        return newRequest;
      });
    return from(savePromise);
  }

  saveLocalFoodRequest(payload: { name: string; division: string; lunchCategory: string }): Observable<any> {
    return this.saveFoodRequest(payload);
  }

  getFoodRequests(): Observable<any[]> {
    const fetchPromise = get(ref(database, 'foodRequests'))
      .then(snap => {
        if (!snap.exists()) {
          return this.getFromLocalStorage();
        }
        const data = snap.val();
        const list = Object.values(data)
          .sort((a: any, b: any) => b.dateTime.localeCompare(a.dateTime));
        localStorage.setItem('localFoodRequests', JSON.stringify(list));
        return list;
      })
      .catch(err => {
        console.warn('Firebase read failed (using localStorage fallback):', err.message);
        return this.getFromLocalStorage();
      });
    return from(fetchPromise);
  }

  getLocalRequests(): Observable<any[]> {
    return this.getFoodRequests();
  }

  private saveToLocalStorage(newRequest: any) {
    try {
      const list = this.getFromLocalStorage();
      list.unshift(newRequest);
      localStorage.setItem('localFoodRequests', JSON.stringify(list));
    } catch (e) {
      console.error('LocalStorage write failed:', e);
    }
  }

  private getFromLocalStorage(): any[] {
    try {
      const data = localStorage.getItem('localFoodRequests');
      const list = data ? JSON.parse(data) : [];
      if (Array.isArray(list)) {
        return list.sort((a: any, b: any) => b.dateTime.localeCompare(a.dateTime));
      }
      return [];
    } catch (e) {
      return [];
    }
  }
}

