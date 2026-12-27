import React, { useState, useEffect } from 'react';
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, PieChart, Pie, Cell, Legend } from 'recharts';
import { Activity, Users, Building, Clock, RefreshCw } from 'lucide-react';
import StatCard from '../common/StatCard';
import Badge from '../common/Badge';
import API from '../../services/api';

export const SystemAnalyticsCharts = () => {
  const [timeframe, setTimeframe] = useState('today');
  const [todayDate, setTodayDate] = useState('');
  const [metrics, setMetrics] = useState({
    totalPatients: 0,
    totalDoctors: 0,
    todayAppointments: 0,
    avgWaitTimeMinutes: 0
  });

  const [departmentData, setDepartmentData] = useState([]);
  const [queueData, setQueueData] = useState([]);
  const [auditLogs, setAuditLogs] = useState([]);
  const [loading, setLoading] = useState(false);

  const fetchAdminAnalytics = async (selectedTimeframe = timeframe) => {
    setLoading(true);
    try {
      const res = await API.get(`/admin/analytics/overview?timeframe=${encodeURIComponent(selectedTimeframe)}`);
      if (res.data?.data) {
        const data = res.data.data;
        if (data.todayDate) setTodayDate(data.todayDate);

        setMetrics({
          totalPatients: Number(data.totalPatients ?? 0),
          totalDoctors: Number(data.totalDoctors ?? 0),
          todayAppointments: Number(data.todayAppointments ?? 0),
          avgWaitTimeMinutes: Number(data.avgWaitTimeMinutes ?? 0)
        });

        setDepartmentData(
          Array.isArray(data.departmentBreakdown)
            ? data.departmentBreakdown.map((d) => ({
                name: d.departmentName || d.departmentId,
                appointments: Number(d.count ?? 0)
              }))
            : []
        );

        const q = data.queueSummary || { completed: 0, serving: 0, waiting: 0 };
        setQueueData(
          [
            { name: 'Completed', value: Number(q.completed ?? 0), color: '#10b981' },
            { name: 'In Room', value: Number(q.serving ?? 0), color: '#6366f1' },
            { name: 'Waiting', value: Number(q.waiting ?? 0), color: '#f59e0b' }
          ].filter((item) => item.value > 0)
        );

        setAuditLogs(
          Array.isArray(data.auditLogs)
            ? data.auditLogs.map((a) => {
                let displayTime = 'Just now';
                if (a.timestamp) {
                  try {
                    const d =
                      typeof a.timestamp === 'string' || typeof a.timestamp === 'number'
                        ? new Date(a.timestamp)
                        : a.timestamp._seconds
                          ? new Date(a.timestamp._seconds * 1000)
                          : a.timestamp.seconds
                            ? new Date(a.timestamp.seconds * 1000)
                            : null;
                    if (d && !isNaN(d.getTime())) {
                      displayTime = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
                    }
                  } catch (_) {}
                }
                return {
                  id: a.id || `aud-${Math.random()}`,
                  action: a.action || 'SYSTEM_EVENT',
                  userRole: a.userRole || a.actorRole || 'admin',
                  resourceId:
                    a.targetId ||
                    a.resourceId ||
                    (a.details && (a.details.patientHealthId || a.details.targetId)) ||
                    'system',
                  time: displayTime
                };
              })
            : []
        );
      }
    } catch (err) {
      console.warn('Admin analytics fetch error:', err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchAdminAnalytics(timeframe);
  }, [timeframe]);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-bold text-xl text-slate-800">Admin Operational Analytics & System Audit Logs</h2>
          <p className="text-xs text-slate-500">
            Real-time Firestore aggregated metrics & security timeline{todayDate ? ` • Today (IST): ${todayDate}` : ''}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <div className="inline-flex bg-slate-100 rounded-xl p-1 text-xs font-bold">
            <button
              type="button"
              onClick={() => setTimeframe('today')}
              className={`px-3 py-1.5 rounded-lg transition ${timeframe === 'today' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'}`}
            >
              Today
            </button>
            <button
              type="button"
              onClick={() => setTimeframe('week')}
              className={`px-3 py-1.5 rounded-lg transition ${timeframe === 'week' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'}`}
            >
              7 Days
            </button>
            <button
              type="button"
              onClick={() => setTimeframe('all')}
              className={`px-3 py-1.5 rounded-lg transition ${timeframe === 'all' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'}`}
            >
              All Time
            </button>
          </div>

          <button
            onClick={() => fetchAdminAnalytics(timeframe)}
            disabled={loading}
            className="px-3.5 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold rounded-xl transition-all flex items-center space-x-1.5"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin text-brand-600' : ''}`} />
            <span>Refresh Analytics</span>
          </button>
        </div>
      </div>

      {/* Metrics Row */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <StatCard title="Total Patients" value={String(metrics.totalPatients)} subtitle="Active Patient Profiles" icon={Users} color="blue" />
        <StatCard title="Active Doctors" value={String(metrics.totalDoctors)} subtitle="Registered Doctors" icon={Building} color="green" />
        <StatCard title="Today's Appointments" value={String(metrics.todayAppointments)} subtitle={todayDate ? `IST: ${todayDate}` : 'Real-time Count'} icon={Activity} color="purple" />
        <StatCard
          title="Avg System Wait Time"
          value={metrics.avgWaitTimeMinutes > 0 ? `${metrics.avgWaitTimeMinutes} min` : '0 min'}
          subtitle="Measured from check-in"
          icon={Clock}
          color="amber"
        />
      </div>

      {/* Visual Recharts Row */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Department Appointment Load Chart */}
        <div className="bg-white p-6 rounded-3xl border border-slate-200 shadow-xl space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="font-bold text-slate-800 text-sm">
              Department Appointment Load ({timeframe === 'today' ? 'Today' : timeframe === 'week' ? 'Last 7 Days' : 'All Time'})
            </h3>
            <Badge variant="primary">RECHARTS</Badge>
          </div>
          <div className="h-64 w-full flex items-center justify-center">
            {departmentData.length > 0 ? (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={departmentData}>
                  <XAxis dataKey="name" stroke="#94a3b8" fontSize={11} />
                  <YAxis stroke="#94a3b8" fontSize={11} allowDecimals={false} />
                  <Tooltip />
                  <Bar dataKey="appointments" fill="#0284c7" radius={[8, 8, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            ) : (
              <p className="text-xs text-slate-400">No appointments found for this timeframe.</p>
            )}
          </div>
        </div>

        {/* Queue Status Distribution Chart */}
        <div className="bg-white p-6 rounded-3xl border border-slate-200 shadow-xl space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="font-bold text-slate-800 text-sm">Today's Queue Breakdown</h3>
            <Badge variant="success">LIVE STATUS</Badge>
          </div>
          <div className="h-64 w-full flex items-center justify-center">
            {queueData.length > 0 ? (
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie data={queueData} dataKey="value" nameKey="name" cx="50%" cy="46%" outerRadius={78} label>
                    {queueData.map((entry, index) => (
                      <Cell key={`cell-${index}`} fill={entry.color} />
                    ))}
                  </Pie>
                  <Tooltip />
                  <Legend verticalAlign="bottom" height={28} />
                </PieChart>
              </ResponsiveContainer>
            ) : (
              <p className="text-xs text-slate-400">No active queue entries for today.</p>
            )}
          </div>
        </div>
      </div>

      {/* Audit Logs Timeline */}
      <div className="bg-white rounded-3xl p-6 border border-slate-200 shadow-xl space-y-4">
        <div className="flex items-center justify-between pb-3 border-b border-slate-100">
          <div>
            <h3 className="font-bold text-slate-800 text-base">Healthcare System Activity & Audit Timeline</h3>
            <p className="text-xs text-slate-500">Real-time log of data edits, prescription creation, and security events</p>
          </div>
          <Badge variant="info">AUDIT TRAIL</Badge>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 text-[10px] font-bold text-slate-400 uppercase tracking-wider">
                <th className="py-3 px-3">Event Action</th>
                <th className="py-3 px-3">User Role</th>
                <th className="py-3 px-3">Target Resource</th>
                <th className="py-3 px-3 text-right">Time</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs">
              {auditLogs.length === 0 ? (
                <tr>
                  <td colSpan={4} className="py-6 text-center text-slate-400">
                    No audit log events recorded yet.
                  </td>
                </tr>
              ) : (
                auditLogs.map((log) => (
                  <tr key={log.id} className="hover:bg-slate-50/80 transition-colors">
                    <td className="py-3 px-3 font-semibold text-slate-800">{log.action}</td>
                    <td className="py-3 px-3">
                      <span className="px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 text-[10px] font-bold uppercase">
                        {log.userRole}
                      </span>
                    </td>
                    <td className="py-3 px-3 font-mono text-slate-500">{log.resourceId}</td>
                    <td className="py-3 px-3 text-right text-slate-400">{log.time}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};

export default SystemAnalyticsCharts;
