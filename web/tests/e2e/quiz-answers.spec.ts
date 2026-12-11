import { expect, test, type Page } from '@playwright/test';
import { evidence, observation, startDemo } from './qa-helpers';

/**
 * Quiz authoring and results, in the demo, where changes stay in the browser
 * and nothing reaches the API or the database:
 *   TC-QZ-01  the AI writes every question type, each on a criterion
 *   TC-QZ-02  an essay's grading notes can be read and edited
 *   TC-QZ-03  every other question type has an editable explanation
 *   TC-QZ-04  an instructor can view a student's answers from the results
 *   TC-QZ-05  a student who has not submitted has no answers to view
 *   TC-QZ-06  the essay grader shows the AI's grade and the grading notes
 *   TC-QZ-07  an essay the AI has not graded opens with the AI's recommended score, which saves as the instructor's grade
 */

/** Creates a quiz with the AI from the New Quiz page and lands in its editor. */
async function createAiQuiz(page: Page, types: string[]) {
  await page.goto('/instructor/assessments/new');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await page.getByLabel('Title').fill('QA mixed-type quiz');
  // The quiz counts toward a course, so one is chosen first.
  await page.getByRole('radiogroup', { name: 'Course' }).getByRole('radio').first().click();
  await page.getByRole('radiogroup', { name: 'Question source' }).getByRole('radio', { name: /With AI/ }).click();
  const group = page.getByRole('group', { name: 'Question types' });
  // Multiple choice starts on, and at least one type must stay on: switch the
  // wanted ones on first, then the others off.
  const labels = ['Multiple choice', 'True or false', 'Identification', 'Essay'];
  for (const wanted of [true, false]) {
    for (const label of labels.filter((l) => types.includes(l) === wanted)) {
      const button = group.getByRole('button', { name: label });
      if (((await button.getAttribute('aria-pressed')) === 'true') !== wanted) await button.click();
    }
  }
  await page.getByRole('button', { name: /Create & Generate Quiz/ }).click();
  await expect(page).toHaveURL(/\/instructor\/assessments\/[^/]+(\?|$)/, { timeout: 30_000 });
  await expect(page.getByRole('heading', { name: /^Questions \(\d+\)/ })).toBeVisible();
  // Each criterion's questions sit in a section that starts folded.
  for (const header of await page.locator('button[aria-expanded="false"]').filter({ hasText: /questions?, at least/ }).all()) {
    await header.click();
  }
  await expect(page.getByRole('button', { name: 'Save question' }).first()).toBeVisible();
}

test.describe('Quiz authoring and results, demo', () => {
  test.beforeEach(async ({ page }) => {
    await startDemo(page, 'Instructor');
  });

  test('TC-QZ-01: the AI writes every question type, each on a criterion', async ({ page }, testInfo) => {
    await createAiQuiz(page, ['Multiple choice', 'True or false', 'Identification', 'Essay']);
    const types = await page.locator('select').evaluateAll((selects) =>
      selects.map((s) => (s as HTMLSelectElement).selectedOptions[0]?.textContent?.trim() ?? ''),
    );
    for (const type of ['Multiple choice', 'True / False', 'Identification', 'Essay']) {
      expect(types, `a ${type} question`).toContain(type);
    }
    // Nothing is left unassigned, so every question can be served.
    await expect(page.getByText(/never served/i)).toHaveCount(0);
    // Every question's Criteria dropdown (the one with an "Unassigned" option) has a criterion chosen.
    const criteria = page.locator('select').filter({ has: page.locator('option', { hasText: 'Unassigned' }) });
    const drafts = await page.getByRole('button', { name: 'Save question' }).count();
    expect(drafts, 'AI drafts').toBeGreaterThan(1);
    await expect(criteria).toHaveCount(drafts);
    for (const select of await criteria.all()) await expect(select).not.toHaveValue('');
    await evidence(page, testInfo, 'TC-QZ-01-mixed-quiz', { fullPage: true });
    await observation(testInfo, 'TC-QZ-01-types', `Question types shown: ${types.join(', ')}\n`);
  });

  test('TC-QZ-02: an essay’s grading notes can be read and edited', async ({ page }, testInfo) => {
    await createAiQuiz(page, ['Essay']);
    const notes = page.getByLabel(/^Grading notes/).first();
    await expect(notes).toBeVisible();
    await expect(notes).toBeEnabled();
    expect((await notes.inputValue()).trim().length, 'generated notes').toBeGreaterThan(0);
    await notes.fill('Names the first safe action. Gives the rationale. Documents the result.');
    await expect(notes).toHaveValue(/rationale/);
    // Emptying the notes warns that the AI will judge without them.
    await notes.fill('');
    await expect(page.getByText(/No grading notes yet/).first()).toBeVisible();
    await evidence(page, testInfo, 'TC-QZ-02-grading-notes');
  });

  test('TC-QZ-03: every other question type has an editable explanation', async ({ page }, testInfo) => {
    await createAiQuiz(page, ['Multiple choice', 'True or false', 'Identification']);
    const explanations = page.getByLabel(/^Explanation/);
    expect(await explanations.count()).toBeGreaterThan(0);
    for (const box of await explanations.all()) {
      await expect(box).toBeEnabled();
      expect((await box.inputValue()).trim().length, 'generated explanation').toBeGreaterThan(0);
    }
    await explanations.first().fill('Edited by the instructor.');
    await expect(explanations.first()).toHaveValue('Edited by the instructor.');
    await expect(page.getByLabel(/^Grading notes/)).toHaveCount(0);
    await evidence(page, testInfo, 'TC-QZ-03-explanations');
  });

  test('TC-QZ-04: an instructor can view a student’s answers from the results', async ({ page }, testInfo) => {
    await page.goto('/instructor/assessments');
    await page.getByRole('button', { name: 'Results' }).first().click();
    await expect(page).toHaveURL(/\/instructor\/assessments\/[^/]+\/results/);
    const view = page.getByRole('button', { name: 'View answers' });
    await expect(view.first()).toBeVisible();
    await view.first().click();
    const dialog = page.getByRole('dialog', { name: 'Quiz answers' });
    await expect(dialog).toBeVisible();
    // Each try shows its score and how many answers were right.
    await expect(dialog.getByText(/Score .*% · \d+\/\d+ right/).first()).toBeVisible();
    // Each answer is marked, and the right option is named.
    await expect(dialog.getByText(/^(Correct|Wrong)$/).first()).toBeVisible();
    await expect(dialog.getByText(/Correct answer|Student's answer/).first()).toBeVisible();
    await evidence(page, testInfo, 'TC-QZ-04-answers');
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  });

  test('TC-QZ-05: a student who has not submitted has no answers to view', async ({ page }) => {
    await page.goto('/instructor/assessments');
    await expect(page.getByRole('button', { name: 'Results' }).first()).toBeVisible();
    const quizzes = await page.getByRole('button', { name: 'Results' }).count();
    // Look through the quizzes for one with a student who has not started.
    for (let i = 0; i < quizzes; i++) {
      await page.goto('/instructor/assessments');
      await page.getByRole('button', { name: 'Results' }).nth(i).click();
      await expect(page).toHaveURL(/\/instructor\/assessments\/[^/]+\/results/);
      const rows = page.getByRole('row').filter({ hasText: /Not started/ });
      // Wait for the table to fill before counting rows.
      await expect(page.getByRole('row').filter({ hasText: /Submitted|In progress|Not started/ }).first()).toBeVisible();
      if ((await rows.count()) > 0) {
        await expect(rows.first().getByRole('button', { name: 'View answers' })).toHaveCount(0);
        return;
      }
    }
    test.skip(true, 'every student in every demo quiz has started');
  });

  test('TC-QZ-06: the essay grader shows the AI’s grade and the grading notes', async ({ page }, testInfo) => {
    await page.goto('/instructor/assessments');
    await page.getByRole('button', { name: 'Results' }).first().click();
    await expect(page).toHaveURL(/\/instructor\/assessments\/[^/]+\/results/);
    // Demo quizzes carry an essay, so each student with a submission has an Essays link.
    const essays = page.getByRole('button', { name: /^(Essays|Grade essays?)$/ });
    await expect(essays.first()).toBeVisible();
    await essays.first().click();
    const dialog = page.getByRole('dialog', { name: 'Grade essays' });
    await expect(dialog).toBeVisible();
    // The student's answer and the points are there, and so are the notes the AI scored against.
    await expect(dialog.getByText(/^Points/).first()).toBeVisible();
    const notes = dialog.getByText(/^Grading notes/).first();
    await expect(notes).toBeVisible();
    await notes.click();
    await expect(dialog.getByText(/Confirms the patient's identity/).first()).toBeVisible();
    await evidence(page, testInfo, 'TC-QZ-06-essay-grader');
  });

  test('TC-QZ-07: an ungraded essay opens with the AI’s recommended score, which saves as a grade', async ({ page }, testInfo) => {
    await page.goto('/instructor/assessments');
    await expect(page.getByRole('button', { name: 'Results' }).first()).toBeVisible();
    const quizzes = await page.getByRole('button', { name: 'Results' }).count();
    // Look through the quizzes for a student whose essay still waits to be graded.
    let found = false;
    for (let i = 0; i < quizzes && !found; i++) {
      await page.goto('/instructor/assessments');
      await page.getByRole('button', { name: 'Results' }).nth(i).click();
      await expect(page).toHaveURL(/\/instructor\/assessments\/[^/]+\/results/);
      await expect(page.getByRole('row').filter({ hasText: /Submitted|In progress|Not started/ }).first()).toBeVisible();
      const toGrade = page.getByRole('button', { name: /^Grade essays?$/ });
      if ((await toGrade.count()) > 0) {
        await toGrade.first().click();
        found = true;
      }
    }
    test.skip(!found, 'no demo essay is waiting to be graded');
    const dialog = page.getByRole('dialog', { name: 'Grade essays' });
    await expect(dialog.getByText('To grade').first()).toBeVisible();
    // The recommendation arrives, filled into the points box and marked as the AI's.
    await expect(dialog.getByText(/AI recommended/).first()).toBeVisible();
    const points = dialog.getByRole('spinbutton').first();
    await expect(points).not.toHaveValue('');
    await expect(dialog.getByPlaceholder('Feedback for the student (optional)').first()).not.toHaveValue('');
    await evidence(page, testInfo, 'TC-QZ-07-recommended-score');
    // Nothing counts until it is saved; saving grades the essay.
    await dialog.getByRole('button', { name: 'Save changes' }).first().click();
    await expect(dialog.getByText('To grade')).toHaveCount(0);
    await expect(dialog.getByText(/Graded · \d+%/).first()).toBeVisible();
  });
});
