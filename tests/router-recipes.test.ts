import assert from "node:assert/strict";
import { test } from "node:test";
import { buildRecipes, STATE_NAMES } from "../src/router/recipes";
import { installFetchThrower } from "./helpers/fetch-jail";

test("STATE_NAMES has all 50 states, DC and PR", () => {
  assert.equal(Object.keys(STATE_NAMES).length, 52);
  assert.equal(new Set(Object.values(STATE_NAMES)).size, 52);
  assert.equal(STATE_NAMES.AL, "Alabama");
  assert.equal(STATE_NAMES.AK, "Alaska");
  assert.equal(STATE_NAMES.HI, "Hawaii");
  assert.equal(STATE_NAMES.OH, "Ohio");
  assert.equal(STATE_NAMES.WY, "Wyoming");
  assert.equal(STATE_NAMES.DC, "District of Columbia");
  assert.equal(STATE_NAMES.PR, "Puerto Rico");
});

test("builds four sites per title in order, ignores the fourth title, and adds one state bank", () => {
  const recipes = buildRecipes({
    titles: ["forklift operator", "warehouse associate", "order picker", "cashier"],
    place: { town: "Dayton", state: "OH" },
  });

  assert.deepEqual(recipes, [
    {
      site: "LinkedIn",
      label: "LinkedIn: forklift operator near Dayton, OH",
      url: "https://www.linkedin.com/jobs/search/?keywords=forklift%20operator&location=Dayton%2C%20OH&sortBy=DD&f_TPR=r604800",
      note: "Not checked by us. Its 'Under 10 applicants' filter shows jobs few people have applied to.",
    },
    {
      site: "Indeed",
      label: "Indeed: forklift operator near Dayton, OH",
      url: "https://www.indeed.com/jobs?q=forklift%20operator&l=Dayton%2C%20OH&sort=date&fromage=7",
      note: "Not checked by us.",
    },
    {
      site: "Google Jobs",
      label: "Google Jobs: forklift operator near Dayton, OH",
      url: "https://www.google.com/search?udm=8&q=forklift%20operator%20jobs%20near%20Dayton%2C%20OH",
      note: "Not checked by us. Set these yourself: days.",
    },
    {
      site: "USAJOBS",
      label: "USAJOBS: forklift operator near Dayton, OH",
      url: "https://www.usajobs.gov/Search/Results?k=forklift%20operator&l=Dayton%2C%20OH",
      note: "Not checked by us. Set these yourself: days.",
    },
    {
      site: "LinkedIn",
      label: "LinkedIn: warehouse associate near Dayton, OH",
      url: "https://www.linkedin.com/jobs/search/?keywords=warehouse%20associate&location=Dayton%2C%20OH&sortBy=DD&f_TPR=r604800",
      note: "Not checked by us. Its 'Under 10 applicants' filter shows jobs few people have applied to.",
    },
    {
      site: "Indeed",
      label: "Indeed: warehouse associate near Dayton, OH",
      url: "https://www.indeed.com/jobs?q=warehouse%20associate&l=Dayton%2C%20OH&sort=date&fromage=7",
      note: "Not checked by us.",
    },
    {
      site: "Google Jobs",
      label: "Google Jobs: warehouse associate near Dayton, OH",
      url: "https://www.google.com/search?udm=8&q=warehouse%20associate%20jobs%20near%20Dayton%2C%20OH",
      note: "Not checked by us. Set these yourself: days.",
    },
    {
      site: "USAJOBS",
      label: "USAJOBS: warehouse associate near Dayton, OH",
      url: "https://www.usajobs.gov/Search/Results?k=warehouse%20associate&l=Dayton%2C%20OH",
      note: "Not checked by us. Set these yourself: days.",
    },
    {
      site: "LinkedIn",
      label: "LinkedIn: order picker near Dayton, OH",
      url: "https://www.linkedin.com/jobs/search/?keywords=order%20picker&location=Dayton%2C%20OH&sortBy=DD&f_TPR=r604800",
      note: "Not checked by us. Its 'Under 10 applicants' filter shows jobs few people have applied to.",
    },
    {
      site: "Indeed",
      label: "Indeed: order picker near Dayton, OH",
      url: "https://www.indeed.com/jobs?q=order%20picker&l=Dayton%2C%20OH&sort=date&fromage=7",
      note: "Not checked by us.",
    },
    {
      site: "Google Jobs",
      label: "Google Jobs: order picker near Dayton, OH",
      url: "https://www.google.com/search?udm=8&q=order%20picker%20jobs%20near%20Dayton%2C%20OH",
      note: "Not checked by us. Set these yourself: days.",
    },
    {
      site: "USAJOBS",
      label: "USAJOBS: order picker near Dayton, OH",
      url: "https://www.usajobs.gov/Search/Results?k=order%20picker&l=Dayton%2C%20OH",
      note: "Not checked by us. Set these yourself: days.",
    },
    {
      site: "State job bank",
      label: "State job bank: forklift operator, warehouse associate, order picker in Ohio",
      url: "https://ohiomeansjobs.ohio.gov/",
      note: "Not checked by us. Set these yourself: days. Search for: forklift operator, warehouse associate, order picker.",
    },
  ]);
});

test("remote with a place adds the filter to each site where it applies", () => {
  const recipes = buildRecipes({
    titles: ["forklift operator"],
    place: { town: "Dayton", state: "OH" },
    remote: true,
  });

  assert.deepEqual(recipes, [
    {
      site: "LinkedIn",
      label: "LinkedIn: forklift operator near Dayton, OH",
      url: "https://www.linkedin.com/jobs/search/?keywords=forklift%20operator&location=Dayton%2C%20OH&sortBy=DD&f_WT=2&f_TPR=r604800",
      note: "Not checked by us. Its 'Under 10 applicants' filter shows jobs few people have applied to.",
    },
    {
      site: "Indeed",
      label: "Indeed: forklift operator near Dayton, OH",
      url: "https://www.indeed.com/jobs?q=forklift%20operator%20remote&l=Dayton%2C%20OH&sort=date&fromage=7",
      note: "Not checked by us.",
    },
    {
      site: "Google Jobs",
      label: "Google Jobs: forklift operator near Dayton, OH",
      url: "https://www.google.com/search?udm=8&q=forklift%20operator%20jobs%20remote%20near%20Dayton%2C%20OH",
      note: "Not checked by us. Set these yourself: days.",
    },
    {
      site: "USAJOBS",
      label: "USAJOBS: forklift operator near Dayton, OH",
      url: "https://www.usajobs.gov/Search/Results?k=forklift%20operator&l=Dayton%2C%20OH",
      note: "Not checked by us. Set these yourself: remote, days.",
    },
    {
      site: "State job bank",
      label: "State job bank: forklift operator in Ohio",
      url: "https://ohiomeansjobs.ohio.gov/",
      note: "Not checked by us. Set these yourself: remote, days. Search for: forklift operator.",
    },
  ]);
});

test("remote without a place uses the site-specific remote forms", () => {
  const recipes = buildRecipes({
    titles: ["forklift operator"],
    remote: true,
  });

  assert.deepEqual(recipes, [
    {
      site: "LinkedIn",
      label: "LinkedIn: forklift operator in the United States",
      url: "https://www.linkedin.com/jobs/search/?keywords=forklift%20operator&location=United%20States&sortBy=DD&f_WT=2&f_TPR=r604800",
      note: "Not checked by us. Its 'Under 10 applicants' filter shows jobs few people have applied to.",
    },
    {
      site: "Indeed",
      label: "Indeed: forklift operator in the United States",
      url: "https://www.indeed.com/jobs?q=forklift%20operator&l=Remote&sort=date&fromage=7",
      note: "Not checked by us.",
    },
    {
      site: "Google Jobs",
      label: "Google Jobs: forklift operator in the United States",
      url: "https://www.google.com/search?udm=8&q=forklift%20operator%20jobs%20remote",
      note: "Not checked by us. Set these yourself: days.",
    },
    {
      site: "USAJOBS",
      label: "USAJOBS: forklift operator in the United States",
      url: "https://www.usajobs.gov/Search/Results?k=forklift%20operator",
      note: "Not checked by us. Set these yourself: remote, days.",
    },
  ]);
});

test("no place omits location-dependent parts and adds no state bank", () => {
  const recipes = buildRecipes({
    titles: ["forklift operator"],
    remote: false,
  });

  assert.deepEqual(recipes, [
    {
      site: "LinkedIn",
      label: "LinkedIn: forklift operator in the United States",
      url: "https://www.linkedin.com/jobs/search/?keywords=forklift%20operator&location=United%20States&sortBy=DD&f_TPR=r604800",
      note: "Not checked by us. Its 'Under 10 applicants' filter shows jobs few people have applied to.",
    },
    {
      site: "Indeed",
      label: "Indeed: forklift operator in the United States",
      url: "https://www.indeed.com/jobs?q=forklift%20operator&l=&sort=date&fromage=7",
      note: "Not checked by us.",
    },
    {
      site: "Google Jobs",
      label: "Google Jobs: forklift operator in the United States",
      url: "https://www.google.com/search?udm=8&q=forklift%20operator%20jobs",
      note: "Not checked by us. Set these yourself: days.",
    },
    {
      site: "USAJOBS",
      label: "USAJOBS: forklift operator in the United States",
      url: "https://www.usajobs.gov/Search/Results?k=forklift%20operator",
      note: "Not checked by us. Set these yourself: days.",
    },
  ]);
});

test("each job type has the exact filter on every site", () => {
  const cases: Array<{
    type: "full" | "part" | "contract" | "temporary" | "intern";
    linkedin: string;
    indeed: string;
    google: string;
    usajobsNote: string;
    bankNote: string;
  }> = [
    {
      type: "full",
      linkedin:
        "https://www.linkedin.com/jobs/search/?keywords=driver&location=Dayton%2C%20OH&sortBy=DD&f_TPR=r604800&f_JT=F",
      indeed: "https://www.indeed.com/jobs?q=driver%20full%20time&l=Dayton%2C%20OH&sort=date&fromage=7",
      google: "https://www.google.com/search?udm=8&q=driver%20jobs%20full%20time%20near%20Dayton%2C%20OH",
      usajobsNote: "Not checked by us. Set these yourself: days, type.",
      bankNote: "Not checked by us. Set these yourself: days, type. Search for: driver.",
    },
    {
      type: "part",
      linkedin:
        "https://www.linkedin.com/jobs/search/?keywords=driver&location=Dayton%2C%20OH&sortBy=DD&f_TPR=r604800&f_JT=P",
      indeed: "https://www.indeed.com/jobs?q=driver%20part%20time&l=Dayton%2C%20OH&sort=date&fromage=7",
      google: "https://www.google.com/search?udm=8&q=driver%20jobs%20part%20time%20near%20Dayton%2C%20OH",
      usajobsNote: "Not checked by us. Set these yourself: days, type.",
      bankNote: "Not checked by us. Set these yourself: days, type. Search for: driver.",
    },
    {
      type: "contract",
      linkedin:
        "https://www.linkedin.com/jobs/search/?keywords=driver&location=Dayton%2C%20OH&sortBy=DD&f_TPR=r604800&f_JT=C",
      indeed: "https://www.indeed.com/jobs?q=driver%20contract&l=Dayton%2C%20OH&sort=date&fromage=7",
      google: "https://www.google.com/search?udm=8&q=driver%20jobs%20contract%20near%20Dayton%2C%20OH",
      usajobsNote: "Not checked by us. Set these yourself: days, type.",
      bankNote: "Not checked by us. Set these yourself: days, type. Search for: driver.",
    },
    {
      type: "temporary",
      linkedin:
        "https://www.linkedin.com/jobs/search/?keywords=driver&location=Dayton%2C%20OH&sortBy=DD&f_TPR=r604800&f_JT=T",
      indeed: "https://www.indeed.com/jobs?q=driver%20temporary&l=Dayton%2C%20OH&sort=date&fromage=7",
      google: "https://www.google.com/search?udm=8&q=driver%20jobs%20temporary%20near%20Dayton%2C%20OH",
      usajobsNote: "Not checked by us. Set these yourself: days, type.",
      bankNote: "Not checked by us. Set these yourself: days, type. Search for: driver.",
    },
    {
      type: "intern",
      linkedin:
        "https://www.linkedin.com/jobs/search/?keywords=driver&location=Dayton%2C%20OH&sortBy=DD&f_TPR=r604800&f_JT=I",
      indeed: "https://www.indeed.com/jobs?q=driver%20internship&l=Dayton%2C%20OH&sort=date&fromage=7",
      google: "https://www.google.com/search?udm=8&q=driver%20jobs%20internship%20near%20Dayton%2C%20OH",
      usajobsNote: "Not checked by us. Set these yourself: days, type.",
      bankNote: "Not checked by us. Set these yourself: days, type. Search for: driver.",
    },
  ];

  for (const expected of cases) {
    const recipes = buildRecipes({
      titles: ["driver"],
      place: { town: "Dayton", state: "OH" },
      type: expected.type,
    });
    assert.deepEqual(
      recipes.map((recipe) => recipe.site),
      ["LinkedIn", "Indeed", "Google Jobs", "USAJOBS", "State job bank"]
    );
    assert.equal(recipes[0]!.url, expected.linkedin);
    assert.equal(
      recipes[0]!.note,
      "Not checked by us. Its 'Under 10 applicants' filter shows jobs few people have applied to."
    );
    assert.equal(recipes[1]!.url, expected.indeed);
    assert.equal(recipes[1]!.note, "Not checked by us.");
    assert.equal(recipes[2]!.url, expected.google);
    assert.equal(recipes[2]!.note, "Not checked by us. Set these yourself: days.");
    assert.equal(recipes[3]!.url, "https://www.usajobs.gov/Search/Results?k=driver&l=Dayton%2C%20OH");
    assert.equal(recipes[3]!.note, expected.usajobsNote);
    assert.equal(recipes[4]!.url, "https://ohiomeansjobs.ohio.gov/");
    assert.equal(recipes[4]!.note, expected.bankNote);
  }
});

test("days 1, 7 and 30 appear where the site supports them", () => {
  const cases = [
    {
      days: 1,
      linkedin:
        "https://www.linkedin.com/jobs/search/?keywords=driver&location=Dayton%2C%20OH&sortBy=DD&f_TPR=r86400",
      indeed: "https://www.indeed.com/jobs?q=driver&l=Dayton%2C%20OH&sort=date&fromage=1",
    },
    {
      days: 7,
      linkedin:
        "https://www.linkedin.com/jobs/search/?keywords=driver&location=Dayton%2C%20OH&sortBy=DD&f_TPR=r604800",
      indeed: "https://www.indeed.com/jobs?q=driver&l=Dayton%2C%20OH&sort=date&fromage=7",
    },
    {
      days: 30,
      linkedin:
        "https://www.linkedin.com/jobs/search/?keywords=driver&location=Dayton%2C%20OH&sortBy=DD&f_TPR=r2592000",
      indeed: "https://www.indeed.com/jobs?q=driver&l=Dayton%2C%20OH&sort=date&fromage=30",
    },
  ];

  for (const expected of cases) {
    const recipes = buildRecipes({
      titles: ["driver"],
      place: { town: "Dayton", state: "OH" },
      days: expected.days,
    });
    assert.equal(recipes[0]!.url, expected.linkedin);
    assert.equal(recipes[1]!.url, expected.indeed);
    assert.equal(
      recipes[2]!.url,
      "https://www.google.com/search?udm=8&q=driver%20jobs%20near%20Dayton%2C%20OH"
    );
    assert.equal(recipes[3]!.url, "https://www.usajobs.gov/Search/Results?k=driver&l=Dayton%2C%20OH");
  }
});

test("a town with spaces and accents is percent-encoded as UTF-8", () => {
  const recipes = buildRecipes({
    titles: ["line cook"],
    place: { town: "San José", state: "CA" },
  });

  assert.deepEqual(recipes, [
    {
      site: "LinkedIn",
      label: "LinkedIn: line cook near San José, CA",
      url: "https://www.linkedin.com/jobs/search/?keywords=line%20cook&location=San%20Jos%C3%A9%2C%20CA&sortBy=DD&f_TPR=r604800",
      note: "Not checked by us. Its 'Under 10 applicants' filter shows jobs few people have applied to.",
    },
    {
      site: "Indeed",
      label: "Indeed: line cook near San José, CA",
      url: "https://www.indeed.com/jobs?q=line%20cook&l=San%20Jos%C3%A9%2C%20CA&sort=date&fromage=7",
      note: "Not checked by us.",
    },
    {
      site: "Google Jobs",
      label: "Google Jobs: line cook near San José, CA",
      url: "https://www.google.com/search?udm=8&q=line%20cook%20jobs%20near%20San%20Jos%C3%A9%2C%20CA",
      note: "Not checked by us. Set these yourself: days.",
    },
    {
      site: "USAJOBS",
      label: "USAJOBS: line cook near San José, CA",
      url: "https://www.usajobs.gov/Search/Results?k=line%20cook&l=San%20Jos%C3%A9%2C%20CA",
      note: "Not checked by us. Set these yourself: days.",
    },
    {
      site: "State job bank",
      label: "State job bank: line cook in California",
      url: "https://www.caljobs.ca.gov/",
      note: "Not checked by us. Set these yourself: days. Search for: line cook.",
    },
  ]);
});

test("state only uses the full state name", () => {
  const recipes = buildRecipes({
    titles: ["forklift operator"],
    place: { state: "OH" },
  });

  assert.deepEqual(recipes, [
    {
      site: "LinkedIn",
      label: "LinkedIn: forklift operator in Ohio",
      url: "https://www.linkedin.com/jobs/search/?keywords=forklift%20operator&location=Ohio&sortBy=DD&f_TPR=r604800",
      note: "Not checked by us. Its 'Under 10 applicants' filter shows jobs few people have applied to.",
    },
    {
      site: "Indeed",
      label: "Indeed: forklift operator in Ohio",
      url: "https://www.indeed.com/jobs?q=forklift%20operator&l=Ohio&sort=date&fromage=7",
      note: "Not checked by us.",
    },
    {
      site: "Google Jobs",
      label: "Google Jobs: forklift operator in Ohio",
      url: "https://www.google.com/search?udm=8&q=forklift%20operator%20jobs%20near%20Ohio",
      note: "Not checked by us. Set these yourself: days.",
    },
    {
      site: "USAJOBS",
      label: "USAJOBS: forklift operator in Ohio",
      url: "https://www.usajobs.gov/Search/Results?k=forklift%20operator&l=Ohio",
      note: "Not checked by us. Set these yourself: days.",
    },
    {
      site: "State job bank",
      label: "State job bank: forklift operator in Ohio",
      url: "https://ohiomeansjobs.ohio.gov/",
      note: "Not checked by us. Set these yourself: days. Search for: forklift operator.",
    },
  ]);
});

test("DC and PR are accepted as states with their own names and banks", () => {
  const dc = buildRecipes({
    titles: ["policy analyst"],
    place: { state: "DC" },
  });
  assert.deepEqual(dc, [
    {
      site: "LinkedIn",
      label: "LinkedIn: policy analyst in District of Columbia",
      url: "https://www.linkedin.com/jobs/search/?keywords=policy%20analyst&location=District%20of%20Columbia&sortBy=DD&f_TPR=r604800",
      note: "Not checked by us. Its 'Under 10 applicants' filter shows jobs few people have applied to.",
    },
    {
      site: "Indeed",
      label: "Indeed: policy analyst in District of Columbia",
      url: "https://www.indeed.com/jobs?q=policy%20analyst&l=District%20of%20Columbia&sort=date&fromage=7",
      note: "Not checked by us.",
    },
    {
      site: "Google Jobs",
      label: "Google Jobs: policy analyst in District of Columbia",
      url: "https://www.google.com/search?udm=8&q=policy%20analyst%20jobs%20near%20District%20of%20Columbia",
      note: "Not checked by us. Set these yourself: days.",
    },
    {
      site: "USAJOBS",
      label: "USAJOBS: policy analyst in District of Columbia",
      url: "https://www.usajobs.gov/Search/Results?k=policy%20analyst&l=District%20of%20Columbia",
      note: "Not checked by us. Set these yourself: days.",
    },
    {
      site: "State job bank",
      label: "State job bank: policy analyst in District of Columbia",
      url: "https://www.dcnetworks.org/vosnet/Default.aspx",
      note: "Not checked by us. Set these yourself: days. Search for: policy analyst.",
    },
  ]);

  const pr = buildRecipes({
    titles: ["warehouse associate"],
    place: { state: "PR" },
  });
  assert.deepEqual(pr, [
    {
      site: "LinkedIn",
      label: "LinkedIn: warehouse associate in Puerto Rico",
      url: "https://www.linkedin.com/jobs/search/?keywords=warehouse%20associate&location=Puerto%20Rico&sortBy=DD&f_TPR=r604800",
      note: "Not checked by us. Its 'Under 10 applicants' filter shows jobs few people have applied to.",
    },
    {
      site: "Indeed",
      label: "Indeed: warehouse associate in Puerto Rico",
      url: "https://www.indeed.com/jobs?q=warehouse%20associate&l=Puerto%20Rico&sort=date&fromage=7",
      note: "Not checked by us.",
    },
    {
      site: "Google Jobs",
      label: "Google Jobs: warehouse associate in Puerto Rico",
      url: "https://www.google.com/search?udm=8&q=warehouse%20associate%20jobs%20near%20Puerto%20Rico",
      note: "Not checked by us. Set these yourself: days.",
    },
    {
      site: "USAJOBS",
      label: "USAJOBS: warehouse associate in Puerto Rico",
      url: "https://www.usajobs.gov/Search/Results?k=warehouse%20associate&l=Puerto%20Rico",
      note: "Not checked by us. Set these yourself: days.",
    },
    {
      site: "State job bank",
      label: "State job bank: warehouse associate in Puerto Rico",
      url: "https://www.perfil.trabajo.pr.gov/candidate/register",
      note: "Not checked by us. Set these yourself: days. Search for: warehouse associate.",
    },
  ]);
});

test("title values with ampersand, hash, plus and quotes are percent-encoded", () => {
  const recipes = buildRecipes({
    titles: ['R&D "Lab\'s" Technician #1 + Lead'],
  });

  assert.deepEqual(recipes, [
    {
      site: "LinkedIn",
      label: 'LinkedIn: R&D "Lab\'s" Technician #1 + Lead in the United States',
      url: "https://www.linkedin.com/jobs/search/?keywords=R%26D%20%22Lab%27s%22%20Technician%20%231%20%2B%20Lead&location=United%20States&sortBy=DD&f_TPR=r604800",
      note: "Not checked by us. Its 'Under 10 applicants' filter shows jobs few people have applied to.",
    },
    {
      site: "Indeed",
      label: 'Indeed: R&D "Lab\'s" Technician #1 + Lead in the United States',
      url: "https://www.indeed.com/jobs?q=R%26D%20%22Lab%27s%22%20Technician%20%231%20%2B%20Lead&l=&sort=date&fromage=7",
      note: "Not checked by us.",
    },
    {
      site: "Google Jobs",
      label: 'Google Jobs: R&D "Lab\'s" Technician #1 + Lead in the United States',
      url: "https://www.google.com/search?udm=8&q=R%26D%20%22Lab%27s%22%20Technician%20%231%20%2B%20Lead%20jobs",
      note: "Not checked by us. Set these yourself: days.",
    },
    {
      site: "USAJOBS",
      label: 'USAJOBS: R&D "Lab\'s" Technician #1 + Lead in the United States',
      url: "https://www.usajobs.gov/Search/Results?k=R%26D%20%22Lab%27s%22%20Technician%20%231%20%2B%20Lead",
      note: "Not checked by us. Set these yourself: days.",
    },
  ]);
});

test("remote, type and days combine in order", () => {
  const recipes = buildRecipes({
    titles: ["driver"],
    place: { town: "Dayton", state: "OH" },
    remote: true,
    days: 30,
    type: "intern",
  });

  assert.deepEqual(recipes, [
    {
      site: "LinkedIn",
      label: "LinkedIn: driver near Dayton, OH",
      url: "https://www.linkedin.com/jobs/search/?keywords=driver&location=Dayton%2C%20OH&sortBy=DD&f_WT=2&f_TPR=r2592000&f_JT=I",
      note: "Not checked by us. Its 'Under 10 applicants' filter shows jobs few people have applied to.",
    },
    {
      site: "Indeed",
      label: "Indeed: driver near Dayton, OH",
      url: "https://www.indeed.com/jobs?q=driver%20remote%20internship&l=Dayton%2C%20OH&sort=date&fromage=30",
      note: "Not checked by us.",
    },
    {
      site: "Google Jobs",
      label: "Google Jobs: driver near Dayton, OH",
      url: "https://www.google.com/search?udm=8&q=driver%20jobs%20remote%20internship%20near%20Dayton%2C%20OH",
      note: "Not checked by us. Set these yourself: days.",
    },
    {
      site: "USAJOBS",
      label: "USAJOBS: driver near Dayton, OH",
      url: "https://www.usajobs.gov/Search/Results?k=driver&l=Dayton%2C%20OH",
      note: "Not checked by us. Set these yourself: remote, days, type.",
    },
    {
      site: "State job bank",
      label: "State job bank: driver in Ohio",
      url: "https://ohiomeansjobs.ohio.gov/",
      note: "Not checked by us. Set these yourself: remote, days, type. Search for: driver.",
    },
  ]);
});

test("buildRecipes does not fetch anything", () => {
  const jail = installFetchThrower();
  try {
    const recipes = buildRecipes({
      titles: ["forklift operator"],
      place: { town: "Dayton", state: "OH" },
      remote: true,
      type: "full",
    });
    assert.equal(recipes.length, 5);
    assert.deepEqual(jail.calls, []);
  } finally {
    jail.restore();
  }
});
