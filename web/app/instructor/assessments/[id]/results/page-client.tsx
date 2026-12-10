"use client";

import { apiFetch } from "@/app/lib/api";
import { useState, useMemo } from "react";
import { useRouter } from "next/navigation";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import {
  faChevronLeft,
  faClipboardCheck,
  faCircleCheck,
  faCircleMinus,
  faSearch,
  faDownload,
  faChartSimple,
  faFeatherPointed,
} from "@fortawesome/free-solid-svg-icons";
import PageHeader from "../../../../components/PageHeader";
import StatTile from "../../../../components/StatTile";
import Avatar from "../../../../components/Avatar";
import { SkeletonTable } from "../../../../components/skeletons";
import { usePageData } from "../../../../lib/use-page-data";
import { fetchReport, saveBlob } from "../../../../lib/reports/client";
import { loadingToast } from "../../../../components/Toast";
import EssayGradingModal from "./essay-grading";
import AnswersViewerModal from "./answers-viewer";

type Status = "submitted" | "in_progress" | "not_started";

interface StudentResult {
  student_id: string;
  name: string;
  email: string;
  picture_url: string | null;
  sex: "male" | "female" | null;
  section: string | null;
  /** The student's group; grades stay individual. */
  team_id: string | null;
  team_label: string | null;
  status: Status;
  attempt_count: number;
  submitted_count: number;
  /** Ungraded review quizzes past the attempt limit (083); absent in demo data. */
  practice_count?: number;
  /** The average of the student's graded tries. */
  grade: number | null;
  latest_score: number | null;
  latest_submitted_at: string | null;
  latest_time_taken_seconds: number | null;
  /** The latest submission came in after the time limit (still graded). */
  latest_late: boolean;
  /** Tries with an essay still to grade (097); absent before it. */
  to_grade?: number;
}

/** Stable empty fallback, so the filter memos are not invalidated every render. */
const NO_RESULTS: StudentResult[] = [];

interface Summary {
  total: number;
  submitted: number;
  in_progress: number;
  not_started: number;
  average_score: number | null;
  /** Tries with an essay still to grade, over every student shown. */
  to_grade?: number;
}

/** One group's averages over its members' individual grades. */
interface GroupResult {
  team_id: string;
  label: string;
  members: number;
  submitted: number;
  average_score: number | null;
}
const NO_GROUPS: GroupResult[] = [];

/**
 * Which students the table covers: the ones explicitly assigned this
 * assessment, or -- when nobody has been assigned -- everyone who can see it.
 */
type Audience = "assigned" | "visibility";

interface AssessmentRef {
  id: string;
  title: string;
  total_questions: number | null;
  max_attempts: number | null;
  is_published: boolean;
}

const STATUS_LABEL: Record<Status, string> = {
  submitted: "Completed",
  in_progress: "In progress",
  not_started: "Not started",
};

const STATUS_BADGE: Record<Status, string> = {
  submitted: "bg-emerald-50 text-emerald-700 border-emerald-200",
  in_progress: "bg-amber-50 text-amber-700 border-amber-200",
  not_started: "bg-gray-100 text-gray-500 border-gray-200",
};

/** The threshold the score columns already colour on, named once. */
const PASS_MARK = 70;

type ScoreBand = "all" | "passing" | "failing" | "ungraded";

const SELECT_CLASS =
  "cursor-pointer rounded-xl border border-gray-200 bg-surface px-4 py-2.5 text-gray-700 transition-all focus:border-brand-600 focus:outline-none focus:ring-2 focus:ring-brand-600/40";

function formatDateTime(value: string | null): string {
  if (!value) return "—";
  return new Date(value).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function formatDuration(seconds: number | null): string {
  if (seconds === null) return "—";
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return minutes > 0 ? `${minutes}m ${rest}s` : `${rest}s`;
}

/** Blank for an ungraded row rather than a 0%, which would read as a failure. */
function formatScore(score: number | null): string {
  return score === null ? "—" : `${Math.round(score)}%`;
}

export default function AssessmentResultsClient({ assessmentId }: { assessmentId: string }) {
  const router = useRouter();
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<Status | "all">("all");
  const [sectionFilter, setSectionFilter] = useState("all");
  const [groupFilter, setGroupFilter] = useState("all");
  const [scoreFilter, setScoreFilter] = useState<ScoreBand>("all");

  const [grading, setGrading] = useState<{ id: string; name: string } | null>(null);
  const [viewing, setViewing] = useState<{ id: string; name: string } | null>(null);
  const { data, loading, error: loadError, refresh } = usePageData(`faculty:assessment-results:${assessmentId}`, async () => {
    const res = await apiFetch(`/api/faculty/assessments/${assessmentId}/results`, {
      credentials: "include",
    });
    const json = (await res.json()) as {
      assessment?: AssessmentRef;
      results?: StudentResult[];
      summary?: Summary;
      audience?: Audience;
      groups?: GroupResult[];
      has_essays?: boolean;
      error?: string;
    };
    if (!res.ok) throw new Error(json.error ?? "Unable to load results.");
    return {
      assessment: json.assessment ?? null,
      results: json.results ?? NO_RESULTS,
      summary: json.summary ?? null,
      audience: json.audience ?? "visibility",
      groups: json.groups ?? NO_GROUPS,
      hasEssays: json.has_essays ?? false,
    };
  });

  const assessment = data?.assessment ?? null;
  const results = data?.results ?? NO_RESULTS;
  const summary = data?.summary ?? null;
  const hasEssays = data?.hasEssays ?? false;
  const groups = data?.groups ?? NO_GROUPS;
  const audience = data?.audience ?? "visibility";
  const error = loadError instanceof Error ? loadError.message : loadError ? String(loadError) : null;

  /** Only the sections actually present, so the dropdown never offers a dead end. */
  const sectionOptions = useMemo(() => {
    const names = new Set<string>();
    let hasUnassigned = false;
    for (const r of results) {
      if (r.section) names.add(r.section);
      else hasUnassigned = true;
    }
    return { names: [...names].sort((a, b) => a.localeCompare(b)), hasUnassigned };
  }, [results]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return results.filter((r) => {
      if (q && !r.name.toLowerCase().includes(q) && !r.email.toLowerCase().includes(q)) {
        return false;
      }
      // Someone mid-quiz hasn't completed it: they file under Not started.
      if (statusFilter !== "all" && (r.status === "in_progress" ? "not_started" : r.status) !== statusFilter) return false;

      if (groupFilter !== "all" && r.team_id !== groupFilter) {
        return false;
      }
      if (sectionFilter !== "all") {
        const section = r.section ?? "__unassigned__";
        if (section !== sectionFilter) return false;
      }

      // Bands run off the grade, the column the table ranks on. "Ungraded"
      // is its own band rather than a 0, so students who never submitted do
      // not silently count as failing.
      if (scoreFilter === "ungraded" && r.grade !== null) return false;
      if (scoreFilter === "passing" && (r.grade === null || r.grade < PASS_MARK)) {
        return false;
      }
      if (scoreFilter === "failing" && (r.grade === null || r.grade >= PASS_MARK)) {
        return false;
      }

      return true;
    });
  }, [results, search, statusFilter, sectionFilter, groupFilter, scoreFilter]);

  const filtersActive =
    search.trim() !== "" ||
    statusFilter !== "all" ||
    sectionFilter !== "all" ||
    groupFilter !== "all" ||
    scoreFilter !== "all";

  const clearFilters = () => {
    setSearch("");
    setStatusFilter("all");
    setSectionFilter("all");
    setGroupFilter("all");
    setScoreFilter("all");
  };

  /**
   * The Quiz Results report as a PDF: the whole class, section by section and
   * group by group, whatever the filters on screen show.
   */
  const [exporting, setExporting] = useState(false);
  const exportReport = async () => {
    setExporting(true);
    const progress = loadingToast("Building the results report…");
    const report = await fetchReport("/api/faculty/reports", "assessment", assessmentId);
    setExporting(false);
    if ("error" in report) return progress.error(report.error);
    saveBlob(report.blob, report.filename);
    progress.success("Results report downloaded");
  };

  return (
    <div>
      <PageHeader
        badge={{
          icon: <FontAwesomeIcon icon={faClipboardCheck} className="w-3.5 h-3.5" />,
          label: "Quiz Results",
        }}
        title={assessment?.title ?? "Results"}
        subtitle="How each of your students performed on this assessment"
      />

      <div className="mb-4 flex flex-wrap items-center gap-3">
        <button
          onClick={() => router.push("/instructor/assessments")}
          className="flex items-center gap-2 rounded-lg border border-gray-200 bg-surface px-3 py-2 text-sm font-medium text-gray-700 transition-all hover:bg-gray-50"
        >
          <FontAwesomeIcon icon={faChevronLeft} className="h-3.5 w-3.5" />
          Back to Quizzes
        </button>
        {assessment && !assessment.is_published && (
          <span className="rounded-full border border-amber-200 bg-amber-50 px-3 py-1 text-xs font-medium text-amber-700">
            Draft — students cannot take this yet
          </span>
        )}
        <button
          onClick={exportReport}
          disabled={exporting || results.length === 0}
          className="ml-auto flex items-center gap-2 rounded-lg border border-gray-200 bg-surface px-3 py-2 text-sm font-medium text-gray-700 transition-all hover:bg-gray-50 disabled:opacity-40"
        >
          <FontAwesomeIcon icon={faDownload} className="h-3.5 w-3.5" />
          {exporting ? "Building report…" : "Export report"}
        </button>
      </div>

      {error ? (
        <div className="rounded-xl border border-rose-200 bg-rose-50 p-6 text-center text-sm text-rose-700">
          {error}
        </div>
      ) : (
        <>
          <div className="mb-4 grid grid-cols-1 gap-4 sm:grid-cols-3">
            <StatTile
              icon={faCircleCheck}
              value={summary?.submitted ?? 0}
              label="Completed"
              caption={`of ${summary?.total ?? 0} ${
                audience === "assigned" ? "assigned" : "eligible"
              } student${summary?.total === 1 ? "" : "s"}`}
              iconBg="bg-emerald-50"
              iconColor="text-emerald-600"
            />
            <StatTile
              icon={faCircleMinus}
              value={summary?.not_started ?? 0}
              label="Not Started"
              caption="No attempt yet"
              iconBg="bg-gray-100"
              iconColor="text-gray-600"
            />
            <StatTile
              icon={faChartSimple}
              value={summary?.average_score === null ? "—" : `${summary?.average_score ?? 0}%`}
              label="Average Score"
              caption="Average of graded tries per student"
              iconBg="bg-brand-600/10"
              iconColor="text-brand-600"
            />
          </div>

          {summary?.to_grade ? (
            <div className="mb-4 flex flex-wrap items-center gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
              <FontAwesomeIcon icon={faFeatherPointed} className="h-4 w-4 text-amber-600" />
              <span className="min-w-0 flex-1">
                <strong className="font-semibold">
                  {summary.to_grade} {summary.to_grade === 1 ? "try has" : "tries have"} an essay to grade.
                </strong>{" "}
                Essays are graded by AI when the student handed them in, so these are ones the AI could not grade (the
                student has not allowed AI, or it was unavailable). Until you grade it, the essay counts as 0 in the
                student&apos;s grade.
              </span>
              {(() => {
                const next = results.find((r) => r.to_grade);
                return next ? (
                  <button
                    type="button"
                    onClick={() => setGrading({ id: next.student_id, name: next.name })}
                    className="rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-amber-700"
                  >
                    Grade next
                  </button>
                ) : null;
              })()}
            </div>
          ) : null}

          {groups.length > 0 && (
            <div className="mb-4 overflow-hidden rounded-xl border border-hairline bg-surface shadow-tile">
              <p className="border-b border-hairline bg-subtle px-4 py-2 text-[11px] font-semibold uppercase tracking-wider text-gray-500">
                By group
              </p>
              <ul className="divide-y divide-hairline">
                {groups.map((g) => (
                  <li key={g.team_id}>
                    <button
                      onClick={() => setGroupFilter(groupFilter === g.team_id ? "all" : g.team_id)}
                      aria-pressed={groupFilter === g.team_id}
                      className={`flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left text-sm transition-colors hover:bg-subtle ${
                        groupFilter === g.team_id ? "bg-brand-50/60" : ""
                      }`}
                    >
                      <span className="font-medium text-gray-800">{g.label}</span>
                      <span className="flex items-center gap-4 tabular-nums text-gray-600">
                        <span>
                          {g.submitted}/{g.members} completed
                        </span>
                        <span className="w-14 text-right font-semibold text-gray-900">{formatScore(g.average_score)}</span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="mb-4 flex flex-col items-stretch gap-3 sm:flex-row sm:flex-wrap sm:items-center">
            <div className="relative min-w-[220px] flex-1">
              <FontAwesomeIcon
                icon={faSearch}
                className="absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400"
              />
              <input
                type="text"
                placeholder="Search by name or email…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="w-full rounded-xl border border-gray-200 bg-surface py-2.5 pl-11 pr-4 text-gray-700 transition-all placeholder:text-gray-400 focus:border-brand-600 focus:outline-none focus:ring-2 focus:ring-brand-600/40"
              />
            </div>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as Status | "all")}
              aria-label="Filter by status"
              className={SELECT_CLASS}
            >
              <option value="all">All statuses</option>
              <option value="submitted">Completed</option>
              <option value="not_started">Not started</option>
            </select>
            {/* Hidden on a single-section roster, where it can only ever be a
                no-op that costs a click to discover. */}
            {(sectionOptions.names.length > 1 ||
              (sectionOptions.names.length === 1 && sectionOptions.hasUnassigned)) && (
              <select
                value={sectionFilter}
                onChange={(e) => setSectionFilter(e.target.value)}
                aria-label="Filter by section"
                className={SELECT_CLASS}
              >
                <option value="all">All sections</option>
                {sectionOptions.names.map((name) => (
                  <option key={name} value={name}>
                    Section {name}
                  </option>
                ))}
                {sectionOptions.hasUnassigned && (
                  <option value="__unassigned__">Unassigned</option>
                )}
              </select>
            )}
            {groups.length > 0 && (
              <select
                value={groupFilter}
                onChange={(e) => setGroupFilter(e.target.value)}
                aria-label="Filter by group"
                className={SELECT_CLASS}
              >
                <option value="all">All groups</option>
                {groups.map((g) => (
                  <option key={g.team_id} value={g.team_id}>
                    {g.label}
                  </option>
                ))}
              </select>
            )}
            <select
              value={scoreFilter}
              onChange={(e) => setScoreFilter(e.target.value as ScoreBand)}
              aria-label="Filter by score"
              className={SELECT_CLASS}
            >
              <option value="all">Any score</option>
              <option value="passing">Passing ({PASS_MARK}% and above)</option>
              <option value="failing">Below {PASS_MARK}%</option>
              <option value="ungraded">No score yet</option>
            </select>
          </div>

          {filtersActive && (
            <div className="mb-4 flex flex-wrap items-center gap-3 text-sm text-gray-600">
              <span>
                Showing <strong className="font-semibold text-gray-900">{filtered.length}</strong> of{" "}
                {results.length} student{results.length === 1 ? "" : "s"}
              </span>
              <button
                onClick={clearFilters}
                className="font-medium text-brand-600 transition-colors hover:text-brand-700"
              >
                Clear filters
              </button>
            </div>
          )}

          {loading ? (
            <SkeletonTable cols={7} />
          ) : (
            <div className="overflow-hidden rounded-xl border border-hairline bg-surface shadow-tile">
              <div className="overflow-x-auto">
                <table className="w-full">
                  <thead className="border-b border-gray-100 bg-subtle">
                    <tr>
                      {["Student", "Section", "Status", "Grade", "Attempts", "Submitted", "Time"].map(
                        (h) => (
                          <th
                            key={h}
                            className="px-4 py-3 text-left text-[11px] font-semibold uppercase tracking-wider text-gray-500 sm:px-6"
                          >
                            {h}
                          </th>
                        ),
                      )}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-hairline">
                    {filtered.map((r) => (
                      <tr key={r.student_id}>
                        <td className="px-4 py-4 sm:px-6">
                          <div className="flex items-center gap-3">
                            <Avatar
                              name={r.name}
                              src={r.picture_url}
                              userId={r.student_id}
                              sex={r.sex}
                              size="md"
                            />
                            <div className="min-w-0">
                              <p className="truncate font-semibold text-gray-800">{r.name}</p>
                              <p className="truncate text-sm text-gray-500">{r.email}</p>
                            </div>
                          </div>
                        </td>
                        <td className="px-4 py-4 text-sm text-gray-600 sm:px-6">
                          {r.section ?? "Unassigned"}
                          {r.team_label && (
                            <span className="block text-xs text-gray-400">{r.team_label.split(" · ").pop()}</span>
                          )}
                        </td>
                        <td className="px-4 py-4 sm:px-6">
                          <span
                            className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-semibold ${STATUS_BADGE[r.status]}`}
                          >
                            {STATUS_LABEL[r.status]}
                          </span>
                        </td>
                        <td className="px-4 py-4 sm:px-6">
                          {r.grade === null ? (
                            <span className="text-sm text-gray-400">—</span>
                          ) : (
                            <span
                              className={`text-sm font-semibold ${
                                r.grade >= 70 ? "text-brand-600" : "text-rose-600"
                              }`}
                            >
                              {formatScore(r.grade)}
                            </span>
                          )}
                          {r.to_grade ? (
                            <button
                              type="button"
                              onClick={() => setGrading({ id: r.student_id, name: r.name })}
                              className="mt-1 flex items-center gap-1.5 rounded-full bg-amber-50 px-2.5 py-1 text-xs font-semibold text-amber-800 ring-1 ring-amber-200 transition-colors hover:bg-amber-100"
                              title="The grade counts the essay as 0 until you grade it"
                            >
                              <FontAwesomeIcon icon={faFeatherPointed} className="h-3 w-3" />
                              Grade essay{r.to_grade === 1 ? "" : "s"}
                            </button>
                          ) : r.submitted_count > 0 && hasEssays ? (
                            <button
                              type="button"
                              onClick={() => setGrading({ id: r.student_id, name: r.name })}
                              className="mt-1 block text-xs font-medium text-brand-600 hover:text-brand-700"
                            >
                              Essays
                            </button>
                          ) : null}
                          {r.submitted_count > 0 && (
                            <button
                              type="button"
                              onClick={() => setViewing({ id: r.student_id, name: r.name })}
                              className="mt-1 block text-xs font-medium text-brand-600 hover:text-brand-700"
                            >
                              View answers
                            </button>
                          )}
                        </td>
                        <td className="px-4 py-4 text-sm text-gray-600 sm:px-6">
                          {r.attempt_count === 0 ? "—" : r.attempt_count}
                          {r.practice_count ? (
                            <span className="ml-1.5 text-xs text-gray-400" title="Ungraded review quizzes after the last attempt">
                              · +{r.practice_count} review
                            </span>
                          ) : null}
                        </td>
                        <td className="px-4 py-4 text-sm text-gray-500 sm:px-6">
                          {formatDateTime(r.latest_submitted_at)}
                        </td>
                        <td className="px-4 py-4 text-sm text-gray-500 sm:px-6">
                          {formatDuration(r.latest_time_taken_seconds)}
                          {r.latest_late && (
                            <span
                              className="ml-2 rounded-full bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-700"
                              title="Submitted after the time limit. Still graded and counted."
                            >
                              Late
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                    {filtered.length === 0 && (
                      <tr>
                        <td colSpan={7} className="py-12 text-center text-gray-400">
                          {results.length === 0
                            ? audience === "assigned"
                              ? "This assessment is assigned, but not to any of your students"
                              : "No students are targeted by this assessment yet"
                            : "No students match these filters"}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}

      {viewing && (
        <AnswersViewerModal assessmentId={assessmentId} student={viewing} onClose={() => setViewing(null)} />
      )}

      {grading && (
        <EssayGradingModal
          assessmentId={assessmentId}
          student={grading}
          onClose={() => setGrading(null)}
          onGraded={() => void refresh()}
        />
      )}
    </div>
  );
}
