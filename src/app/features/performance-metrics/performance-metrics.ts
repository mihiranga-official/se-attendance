import { Component, inject, signal, OnInit, computed } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { PerformanceService } from '../../core/services/performance.service';
import { AuthService } from '../../core/services/auth.service';
import { UserService } from '../../core/services/user.service';
import { AttendanceService } from '../../core/services/attendance.service';
import { LeaveService } from '../../core/services/leave.service';
import { MonthlySummary, UserProfile } from '../../core/models/user.model';

@Component({
  selector: 'app-performance-metrics',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './performance-metrics.html',
  styleUrl: './performance-metrics.scss'
})
export class PerformanceMetricsComponent implements OnInit {
  private perfSvc = inject(PerformanceService);
  private auth = inject(AuthService);
  private userSvc = inject(UserService);
  private attendanceSvc = inject(AttendanceService);
  private leaveSvc = inject(LeaveService);

  currentYear = new Date().getFullYear();
  currentMonth = new Date().getMonth() + 1;
  
  selectedUser: string | null = null;
  selectedDepartment = 'All';
  
  users = signal<UserProfile[]>([]);
  departments = signal<string[]>(['All']);
  
  summary = signal<MonthlySummary | null>(null);
  trendData = signal<{ month: string, rate: number, isActive: boolean }[]>([]);
  isLoading = signal(false);
  error = signal<string | null>(null);

  // Detail lists for all 10 analytics cards
  lateArrivalsList = signal<any[]>([]);
  earlyLeavesList = signal<any[]>([]);
  halfDaysList = signal<any[]>([]);
  incompleteDaysList = signal<any[]>([]);
  overtimeList = signal<any[]>([]);
  twentyFourHourShiftsList = signal<any[]>([]);
  bonusEligibleList = signal<any[]>([]);
  bonusLostList = signal<any[]>([]);
  freeMealEligibleList = signal<any[]>([]);
  leaveCoverageList = signal<any[]>([]);
  foodRequestsCount = signal(0);
  foodRequestsTotalCost = signal(0);
  foodRequestsList = signal<any[]>([]);
  sundaysWorkedList = signal<any[]>([]);

  isAdmin() {
    return this.auth.isAdmin();
  }

  years = [2024, 2025, 2026];
  months = [
    { v: 1, n: 'January' }, { v: 2, n: 'February' }, { v: 3, n: 'March' },
    { v: 4, n: 'April' }, { v: 5, n: 'May' }, { v: 6, n: 'June' },
    { v: 7, n: 'July' }, { v: 8, n: 'August' }, { v: 9, n: 'September' },
    { v: 10, n: 'October' }, { v: 11, n: 'November' }, { v: 12, n: 'December' }
  ];

  formatDate(dateStr: string): string {
    return new Date(dateStr + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', weekday: 'short' });
  }

  async ngOnInit() {
    this.isLoading.set(true);
    try {
      const user = this.auth.currentUser();
      if (user) {
        this.selectedUser = user.uid;
      }

      if (this.isAdmin()) {
        await this.loadUsers();
      }
      
      if (this.selectedUser) {
        await this.loadMetrics();
      } else {
        this.isLoading.set(false);
      }
    } catch (e: any) {
      this.error.set(e.message || 'Failed to initialize analytics');
      this.isLoading.set(false);
    }
  }

  async loadUsers() {
    const all = await this.userSvc.getAllUsers();
    this.users.set(all);
    const deps = new Set(all.map(u => u.department).filter(Boolean) as string[]);
    this.departments.set(['All', ...Array.from(deps)]);
  }

  get filteredUsers() {
    const dept = this.selectedDepartment;
    if (dept === 'All') return this.users();
    return this.users().filter(u => u.department === dept);
  }

  async loadMetrics() {
    const uid = this.selectedUser;
    if (!uid) return;
    
    this.isLoading.set(true);
    this.error.set(null);
    try {
      const [sum, trend, recent, leaves, foodReqs] = await Promise.all([
        this.perfSvc.getPerformanceData(uid, this.currentYear, this.currentMonth),
        this.perfSvc.getYearlyTrend(uid, this.currentYear),
        this.attendanceSvc.getAttendanceForMonth(uid, this.currentYear, this.currentMonth),
        this.leaveSvc.getLeavesForMonth(uid, this.currentYear, this.currentMonth),
        firstValueFrom(this.attendanceSvc.getFoodRequests())
      ]);
      
      this.summary.set(sum);
      
      if (trend && Array.isArray(trend)) {
        this.trendData.set(trend.map((s, i) => ({
          month: this.months[i]?.n.substring(0, 3) || '???',
          rate: s?.attendancePercentage || 0,
          isActive: (i + 1) === this.currentMonth
        })));
      }

      // Compute lists for hover views
      const sortedRecent = recent.sort((a, b) => a.date.localeCompare(b.date));

      // 1. Late Arrivals
      this.lateArrivalsList.set(
        sortedRecent.filter(r => r.isLate).map(r => ({
          date: r.date,
          info: `${r.lateMinutes || 0} mins late`
        }))
      );

      // 2. Early Leaves
      this.earlyLeavesList.set(
        sortedRecent.filter(r => r.actualStatus === 'Early Leave').map(r => ({
          date: r.date,
          info: `Worked: ${r.workedHours?.toFixed(1) || 0}h`
        }))
      );

      // 3. Half Days
      this.halfDaysList.set(
        sortedRecent.filter(r => r.actualStatus === 'Half Day' || r.status === 'half-day').map(r => ({
          date: r.date,
          info: `Worked: ${r.workedHours?.toFixed(1) || 0}h`
        }))
      );

      // 4. Incomplete Days
      this.incompleteDaysList.set(
        sortedRecent.filter(r => r.actualStatus === 'Incomplete').map(r => ({
          date: r.date,
          info: r.checkOut ? `Checked out: ${r.checkOut}` : 'No checkout'
        }))
      );

      // 5. Overtime Hours
      this.overtimeList.set(
        sortedRecent.filter(r => r.otHours && r.otHours > 0).map(r => ({
          date: r.date,
          info: `OT: +${r.otHours?.toFixed(1)}h`
        }))
      );

      // 6. 24H Shift Count
      this.twentyFourHourShiftsList.set(
        sortedRecent.filter(r => r.shiftType === '24h' || r.is24HourShift).map(r => ({
          date: r.date,
          info: '24 Hour Shift'
        }))
      );

      // 7. Bonus Eligible Days
      const coveredDays = new Set<string>();
      sortedRecent.forEach(r => {
        if (r.checkInDate && r.checkOutDate && r.checkInDate < r.checkOutDate) {
          const spanDates = this.attendanceSvc.getDatesBetween(r.checkInDate, r.checkOutDate);
          for (let i = 1; i < spanDates.length; i++) {
            coveredDays.add(spanDates[i]);
          }
        }
      });

      this.bonusEligibleList.set(
        sortedRecent
          .map(r => {
            const bonuses = r.bonusDaysEarned ?? (r.lostBonus ? 0 : 1);
            const isPresent = r.status === 'present' || r.checkIn;
            return { r, bonuses, isPresent };
          })
          .filter(item => item.isPresent && !coveredDays.has(item.r.date) && item.bonuses > 0)
          .map(item => ({
            date: item.r.date,
            info: item.bonuses > 1 ? `+${item.bonuses} Bonus Days` : '+1 Bonus Day'
          }))
      );

      // 8. Bonus Lost Days
      this.bonusLostList.set(
        sortedRecent
          .map(r => {
            const is24hMulti = !!(r.checkInDate && r.checkOutDate && r.checkInDate < r.checkOutDate);
            let targetDays = 1;
            if (is24hMulti) {
              if (r.bonusDetails && r.bonusDetails.length > 0) {
                targetDays = r.bonusDetails.filter(b =>
                  !b.reason?.includes('Holiday Work')
                ).length;
              } else {
                const spanDates = this.attendanceSvc.getDatesBetween(r.checkInDate!, r.checkOutDate!);
                targetDays = spanDates.length;
              }
            }
            const bonuses = r.bonusDaysEarned ?? (r.lostBonus ? 0 : 1);
            const lost = Math.max(0, targetDays - bonuses);
            const isPresent = r.status === 'present' || r.checkIn;
            return { r, lost, isPresent };
          })
          .filter(item => item.isPresent && !coveredDays.has(item.r.date) && item.lost > 0)
          .map(item => ({
            date: item.r.date,
            info: item.r.notes || (item.lost > 1 ? `Lost ${item.lost} Bonus Days` : 'Lost 1 Bonus Day')
          }))
      );

      // 9. Free Meal Eligible Days
      this.freeMealEligibleList.set(
        sortedRecent.filter(r => r.breakfastEligible || r.nextDayLunchEligible).map(r => {
          const meals = [];
          if (r.breakfastEligible) meals.push('Breakfast');
          if (r.nextDayLunchEligible) meals.push('Next-day Lunch');
          return {
            date: r.date,
            info: meals.join(' & ')
          };
        })
      );

      // 10. Leave Coverage
      this.leaveCoverageList.set(
        leaves.filter(l => l.isCovered).map(l => ({
          date: l.date,
          info: `Covered: ${l.coveredByDate}`,
          reason: l.reason
        })).sort((a, b) => a.date.localeCompare(b.date))
      );

      // 11. Food Requests
      const userName = this.getSelectedUserName();
      const userNameTrimmed = userName ? userName.trim().toLowerCase() : '';
      
      const filteredFoodReqs = (foodReqs || []).filter((req: any) => {
        if (!req.dateTime || !req.name) return false;
        const matchName = req.name.trim().toLowerCase() === userNameTrimmed;
        if (!matchName) return false;
        
        const year = parseInt(req.dateTime.substring(0, 4));
        const month = parseInt(req.dateTime.substring(5, 7));
        return year === this.currentYear && month === this.currentMonth;
      });
      
      this.foodRequestsCount.set(filteredFoodReqs.length);
      
      let totalCost = 0;
      const list = filteredFoodReqs.map((req: any) => {
        const cost = this.parseLunchCost(req.lunchCategory);
        totalCost += cost;
        const datePart = req.dateTime.substring(0, 10);
        return {
          date: datePart,
          info: `${req.lunchCategory}`
        };
      }).sort((a: any, b: any) => a.date.localeCompare(b.date));
      
      this.foodRequestsTotalCost.set(totalCost);
      this.foodRequestsList.set(list);

      // 12. Sundays Worked
      this.sundaysWorkedList.set(
        sortedRecent.filter(r => {
          const isSunday = new Date(r.date + 'T00:00:00').getDay() === 0;
          return isSunday && (r.status === 'present' || r.checkIn);
        }).map(r => ({
          date: r.date,
          info: `Worked: ${r.workedHours?.toFixed(1) || 0}h`
        }))
      );
    } catch (e: any) {
      console.error('Performance Load Error:', e);
      this.error.set('Could not load performance data. Please try again.');
    } finally {
      this.isLoading.set(false);
    }
  }

  onUserChange() {
    this.loadMetrics();
  }

  onDepartmentChange() {
    // Reset selected user if they're not in the new department
    const usersInDept = this.filteredUsers;
    if (this.selectedUser && !usersInDept.find(u => u.uid === this.selectedUser)) {
      this.selectedUser = usersInDept[0]?.uid || null;
      this.loadMetrics();
    }
  }

  getSelectedUserName(): string | null {
    const uid = this.selectedUser;
    if (!uid) return null;
    const matched = this.users().find(u => u.uid === uid);
    if (matched) return matched.name;
    const current = this.auth.userProfile();
    if (current && current.uid === uid) return current.name;
    return null;
  }

  parseLunchCost(cat: string): number {
    if (!cat) return 0;
    const match = cat.match(/Rs\.\s*(\d+)/i);
    return match ? parseInt(match[1]) : 0;
  }

  downloadCSV() {
    const userName = this.getSelectedUserName() || 'Employee';
    const monthName = this.months.find(m => m.v === this.currentMonth)?.n || 'Month';
    const fileName = `Analytics_${userName.replace(/\s+/g, '_')}_${monthName}_${this.currentYear}.csv`;
    
    let csvContent = `Employee Name,${userName}\n`;
    csvContent += `Period,${monthName} ${this.currentYear}\n`;
    csvContent += `Attendance Score,${this.summary()?.attendancePercentage || 0}%\n`;
    csvContent += `Present Days,${this.summary()?.presentDays || 0} days\n`;
    csvContent += `Total Working Days,${this.summary()?.totalWorkingDays || 0} days\n\n`;
    
    csvContent += `Metric,Value,Details\n`;
    csvContent += `Late Arrival Days,${this.summary()?.lateDays || 0},"${this.lateArrivalsList().map(i => `${i.date}: ${i.info}`).join('; ')}"\n`;
    csvContent += `Early Leave Days,${this.summary()?.earlyLeaveDays || 0},"${this.earlyLeavesList().map(i => `${i.date}: ${i.info}`).join('; ')}"\n`;
    csvContent += `Half Days,${this.summary()?.halfDays || 0},"${this.halfDaysList().map(i => `${i.date}: ${i.info}`).join('; ')}"\n`;
    csvContent += `Incomplete Days,${this.summary()?.incompleteDays || 0},"${this.incompleteDaysList().map(i => `${i.date}: ${i.info}`).join('; ')}"\n`;
    csvContent += `Overtime Hours,${this.summary()?.totalOTHours || 0}h,"${this.overtimeList().map(i => `${i.date}: ${i.info}`).join('; ')}"\n`;
    csvContent += `24H Shift Count,${this.summary()?.twentyFourHourShifts || 0},"${this.twentyFourHourShiftsList().map(i => `${i.date}: ${i.info}`).join('; ')}"\n`;
    csvContent += `Bonus Eligible Days,${this.summary()?.bonusEligibleDays || 0},"${this.bonusEligibleList().map(i => `${i.date}: ${i.info}`).join('; ')}"\n`;
    csvContent += `Bonus Lost Days,${this.summary()?.bonusLostDays || 0},"${this.bonusLostList().map(i => `${i.date}: ${i.info}`).join('; ')}"\n`;
    csvContent += `Free Meal Eligible Days,${this.summary()?.freeMealEligibleDays || 0},"${this.freeMealEligibleList().map(i => `${i.date}: ${i.info}`).join('; ')}"\n`;
    csvContent += `Leave Coverage Count,${this.leaveCoverageList().length},"${this.leaveCoverageList().map(i => `${i.date}: ${i.info} (${i.reason})`).join('; ')}"\n`;
    csvContent += `Food Requests Count,${this.foodRequestsCount() || 0},"${this.foodRequestsList().map(i => `${i.date}: ${i.info}`).join('; ')}"\n`;
    csvContent += `Total Food Cost,Rs. ${this.foodRequestsTotalCost() || 0},N/A\n`;
    csvContent += `Sunday Worked Days,${this.summary()?.extraDays || 0},"${this.sundaysWorkedList().map(i => `${i.date}: ${i.info}`).join('; ')}"\n`;
    
    // Create a secure download link and trigger it
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const link = document.createElement('a');
    if (link.download !== undefined) {
      const url = URL.createObjectURL(blob);
      link.setAttribute('href', url);
      link.setAttribute('download', fileName);
      link.style.visibility = 'hidden';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    }
  }
}
