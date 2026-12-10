"use client";

import { useEffect, useState } from "react";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { faCircleCheck, faCircleXmark, faMagnifyingGlassChart, faXmark } from "@fortawesome/free-solid-svg-icons";
import { fetchStudentQuizAnswers, type QuizAnswerAttempt, type QuizAnswerRow } from "../../../../lib/api";
import { EcgLoader } from "../../../../components/EcgLoader";

function formatDate(value: string | null) {
  if (!value) return "";
  return new Date(value).toLocaleDateString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function AnswerCard({ row, number }: { row: QuizAnswerRow; number: number }) {
  const isEssay = row.type === "essay";
  const isShort = row.type === "short_answer";
  const unanswered = !isEssay && !isShort && row.selected_index === null;
  return (
    <li className="space-y-2.5 p-4">
      <div className="flex items-start justify-between gap-3">
        <p className="text-sm font-semibold text-gray-900">
          {number}. {row.question}
        </p>
        <span
          className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-semibold ${
            row.is_correct ? "bg-emerald-50 text-emerald-700" : "bg-rose-50 text-rose-700"
          }`}
        >
          <FontAwesomeIcon icon={row.is_correct ? faCircleCheck : faCircleXmark} className="h-3 w-3" />
          {isEssay && row.essay_points !== null ? `${row.essay_points}/${row.essay_max_points}` : row.is_correct ? "Correct" : "Wrong"}
        </span>
      </div>

      {isEssay ? (
        <p className="text-sm text-gray-500">
          Essay. Read the answer and its grade under <span className="font-medium">Essays</span> in the results table.
        </p>
      ) : isShort ? (
        <div className="space-y-1 text-sm">
          <p className="italic text-gray-500">The typed answer is not kept, only whether it matched.</p>
          {row.correct_text && (
            <p className="text-gray-700">
              Accepted answer: <span className="font-semibold text-emerald-700">{row.correct_text}</span>
            </p>
          )}
        </div>
      ) : (
        <ul className="space-y-1.5">
          {row.options.map((option, i) => {
            const chosen = row.selected_index === i;
            const correct = row.correct_index === i;
            const tone = correct
              ? "border-emerald-300 bg-emerald-50 text-emerald-900"
              : chosen
                ? "border-rose-300 bg-rose-50 text-rose-900"
                : "border-hairline bg-surface text-gray-700";
            return (
              <li key={i} className={`flex items-start justify-between gap-3 rounded-lg border px-3 py-2 text-sm ${tone}`}>
                <span>
                  <span className="mr-2 font-semibold">{String.fromCharCode(65 + i)}.</span>
                  {option}
                </span>
                {(chosen || correct) && (
                  <span className="shrink-0 text-xs font-semibold">
                    {chosen && correct ? "Student's answer · correct" : chosen ? "Student's answer" : "Correct answer"}
                  </span>
                )}
              </li>
            );
          })}
          {unanswered && <li className="text-sm italic text-gray-500">No answer was given.</li>}
        </ul>
      )}

      {row.explanation && !isEssay && (
        <p className="rounded-lg bg-subtle px-3 py-2 text-xs leading-relaxed text-gray-600">
          <span className="font-semibold text-gray-700">Explanation: </span>
          {row.explanation}
        </p>
      )}
    </li>
  );
}

/**
 * One student's answers on a quiz, a try at a time, newest first: what they
 * chose against the right answer, so an instructor can check how a score came
 * about. Read-only; essays are graded in the essay grader.
 */
export default function AnswersViewerModal({
  assessmentId,
  student,
  onClose,
}: {
  assessmentId: string;
  student: { id: string; name: string };
  onClose: () => void;
}) {
  const [attempts, setAttempts] = useState<QuizAnswerAttempt[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void fetchStudentQuizAnswers(assessmentId, student.id).then((result) => {
      if (!live) return;
      setAttempts(result.attempts);
      setError(result.error ?? null);
    });
    return () => {
      live = false;
    };
  }, [assessmentId, student.id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="answers-viewer-title"
        className="flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-hairline bg-surface shadow-overlay"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3 border-b border-hairline bg-subtle px-5 py-3">
          <div className="flex min-w-0 items-center gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-brand-600/10">
              <FontAwesomeIcon icon={faMagnifyingGlassChart} className="h-4 w-4 text-brand-600" />
            </span>
            <div className="min-w-0">
              <h2 id="answers-viewer-title" className="font-display text-lg font-semibold text-gray-900">
                Quiz answers
              </h2>
              <p className="truncate text-sm text-gray-500">{student.name}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="rounded-lg p-2 text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-600"
          >
            <FontAwesomeIcon icon={faXmark} className="h-5 w-5" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-5 [scrollbar-width:thin]">
          {attempts === null && (
            <div className="flex justify-center py-10">
              <EcgLoader />
            </div>
          )}
          {attempts !== null && attempts.length === 0 && (
            <p className="py-8 text-center text-sm text-gray-500">{error ?? "This student has no submitted answers on this quiz yet."}</p>
          )}
          {attempts?.map((attempt, index) => (
            <section key={attempt.attempt_id} className="overflow-hidden rounded-xl border border-hairline">
              <header className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline bg-subtle px-4 py-2.5">
                <p className="text-sm font-semibold text-gray-800">
                  {attempts.length > 1 ? `Try ${attempts.length - index} · ` : ""}
                  {formatDate(attempt.submitted_at)}
                </p>
                <span className="rounded-full bg-white px-2.5 py-0.5 text-xs font-semibold text-gray-700 ring-1 ring-hairline">
                  Score {attempt.score === null ? "—" : `${Math.round(attempt.score)}%`}
                  {attempt.answers.length > 0 && (
                    <> · {attempt.answers.filter((a) => a.is_correct).length}/{attempt.answers.length} right</>
                  )}
                </span>
              </header>
              {attempt.answers.length === 0 ? (
                <p className="p-4 text-sm text-gray-500">No per-question answers were saved for this try.</p>
              ) : (
                <ul className="divide-y divide-hairline">
                  {attempt.answers.map((row, i) => (
                    <AnswerCard key={row.question_id} row={row} number={i + 1} />
                  ))}
                </ul>
              )}
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
