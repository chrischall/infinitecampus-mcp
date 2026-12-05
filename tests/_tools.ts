// The full advertised tool list (the same wire a client sees), registered on an
// in-memory server with a configured but never-called client. Shared by the
// annotation and _meta.mint meta-tests.
import type { McpServer } from '@modelcontextprotocol/server';
import { listRegisteredTools, type ListedTool } from '@chrischall/mcp-utils/test';
import { ICClient } from '../src/client.js';
import { registerDistrictTools } from '../src/tools/districts.js';
import { registerStudentTools } from '../src/tools/students.js';
import { registerScheduleTools } from '../src/tools/schedule.js';
import { registerAssignmentTools } from '../src/tools/assignments.js';
import { registerGradeTools } from '../src/tools/grades.js';
import { registerAttendanceTools } from '../src/tools/attendance.js';
import { registerBehaviorTools } from '../src/tools/behavior.js';
import { registerFoodServiceTools } from '../src/tools/foodservice.js';
import { registerMessageTools } from '../src/tools/messages.js';
import { registerDocumentTools } from '../src/tools/documents.js';
import { registerCalendarTools } from '../src/tools/calendar.js';
import { registerAttendanceEventsTools } from '../src/tools/attendance_events.js';
import { registerRecentGradesTools } from '../src/tools/recent_grades.js';
import { registerTeacherTools } from '../src/tools/teachers.js';
import { registerAssessmentTools } from '../src/tools/assessments.js';
import { registerFeeTools } from '../src/tools/fees.js';
import { registerFeaturesTools } from '../src/tools/features.js';
import { registerHealthcheckTools } from '../src/tools/healthcheck.js';

const account = {
  name: 'anoka',
  baseUrl: 'https://anoka.infinitecampus.org',
  district: 'anoka',
  username: 'u',
  password: 'p',
};

export function advertisedTools(): Promise<ListedTool[]> {
  const client = new ICClient(account);
  return listRegisteredTools([
    (server: McpServer) => registerDistrictTools(server, client),
    (server: McpServer) => registerStudentTools(server, client),
    (server: McpServer) => registerScheduleTools(server, client),
    (server: McpServer) => registerAssignmentTools(server, client),
    (server: McpServer) => registerGradeTools(server, client),
    (server: McpServer) => registerAttendanceTools(server, client),
    (server: McpServer) => registerBehaviorTools(server, client),
    (server: McpServer) => registerFoodServiceTools(server, client),
    (server: McpServer) => registerMessageTools(server, client),
    (server: McpServer) => registerDocumentTools(server, client),
    (server: McpServer) => registerCalendarTools(server, client),
    (server: McpServer) => registerAttendanceEventsTools(server, client),
    (server: McpServer) => registerRecentGradesTools(server, client),
    (server: McpServer) => registerTeacherTools(server, client),
    (server: McpServer) => registerAssessmentTools(server, client),
    (server: McpServer) => registerFeeTools(server, client),
    (server: McpServer) => registerFeaturesTools(server, client),
    (server: McpServer) => registerHealthcheckTools(server, { account, source: 'env', configError: null, client }),
  ]);
}
