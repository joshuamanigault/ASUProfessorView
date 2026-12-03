import { RateMyProfessor } from "rate-my-professor-api-ts"

interface ProfessorData {
  firstName: string;
  lastName: string;
  legacyId: number;
  avgRating: number;
  avgDifficulty: number;
  numRatings: number;
  department: string;
  wouldTakeAgainPercent?: number;
  topTags?: string[];
}

interface CachedProfessor {
  value: ProfessorData;
  expiry: number;
}

const storage = chrome.storage.local;
const CACHE_DURATION = 10 * 60 * 1000; // This is 10 mins in ms
const CLEANUP_INTERVAL = 10 // 10 minutes
const CLEANUP_ALARM_NAME = 'cleanupExpiredEntries';
const CACHE_CLEAR_MESSAGE = "clearProfessorCache";
const ASU_CAMPUSES = [
  "Arizona State University",
  "Arizona State University - Polytechnic Campus",
  "Arizona State University - West Campus"
]


async function checkAlarmState(): Promise<void> {
  try {
    const alarm = await chrome.alarms.get(CLEANUP_ALARM_NAME);

    if (!alarm) {
      await chrome.alarms.create(CLEANUP_ALARM_NAME, { periodInMinutes: CLEANUP_INTERVAL })
    }
  }
  catch (error) {
    console.error('Error checking or creating alarm: ', error);
  }
}

checkAlarmState();

async function cleanupExpiredEntries(): Promise<void> {
  try {
    const allEntries = await storage.get(null);
    const keysToRemove: string[] = [];
    const now = Date.now();
 
    for (const [key, value] of Object.entries(allEntries)) {
      if (value && typeof value === 'object' && 'expiry' in value) {
        if (now >= value.expiry) {
          keysToRemove.push(key);
        }
      }
    }

    if (keysToRemove.length > 0) {
      await storage.remove(keysToRemove);
    }
  }
  catch (error) {
    console.error("Error during cleanup of expired entries: ", error);
  }
}

async function setWithExpiration(key: string, value: ProfessorData, ttl: number): Promise<void> {
  const item: CachedProfessor = {
    value: value,
    expiry: Date.now() + ttl
  }

  await storage.set({ [key]: item});
}

async function getWithExpiration(key: string): Promise<ProfessorData | null> {
  const result = await storage.get([key]);
  const item: CachedProfessor | undefined = result[key];

  if (!item) {
    return null;
  }

  if (Date.now() >= item.expiry) {
    await storage.remove([key]);
    return null;
  }

  return item.value;
}

async function getTagFrequency(professorName: string, campus: string): Promise<Map<string, number> | null> {
  try {
    const rmp_instance = new RateMyProfessor(campus, professorName);
    const result = await rmp_instance.get_comments_by_professor();

    if (!result || result.length === 0) {
      return null;
    }

    const parsedTags: string[] = []
     for (const obj of result) {
      if (!obj.rating_tags) {
        continue;
      }

      const tags = obj.rating_tags.split('--').map(tag => tag.trim());
      parsedTags.push(...tags);
    }
    
    const tagFrequency = new Map<string, number>();
    for (const tag of parsedTags) {
      const count = tagFrequency.get(tag) || 0;
      tagFrequency.set(tag, count + 1);
    }
    return tagFrequency;
  }
  catch (error) {
    console.error("Error fetching comments:", error);
    return null;
  }
}

// Function to get top 5 tags by freq
async function getTopTags(professorName: string, campus: string): Promise<string[] | null>{
  try {
    const tagFrequency = await getTagFrequency(professorName, campus);
    if (tagFrequency === null) {
      return null;
    }

    if (tagFrequency.size >= 1 && tagFrequency.size <= 5) {
      return Array.from(tagFrequency.keys());
    }

    const sortedTags = Array.from(tagFrequency.entries());
    sortedTags.sort((a, b) => b[1] - a[1]);
    const top5Entries = sortedTags.slice(0, 5);
    const topTags = top5Entries.map(entry => entry[0]);

    return topTags;
  }
  catch (error) {
    console.error("Error getting top tags:", error);
    return null;
  }
}

async function searchAsuCampuses(professorName: string): Promise<ProfessorData> {
  const errors: string[] = [];
  
  // Try original name first
  const namesToTry = [professorName];
  const nameParts = professorName.split(' ');
  
  // Add variations
  if (nameParts.length >= 2) {
    const firstName = nameParts[0];
    const lastName = nameParts[nameParts.length - 1];
    const splicedName = `${firstName} ${lastName}`;
    namesToTry.push(splicedName);
  }

  // Add hyphenated last name variation if professor has three names
  if (nameParts.length === 3) {
    const nameWithHyphen = `${nameParts[0]} ${nameParts[1]}-${nameParts[2]}`;
    namesToTry.push(nameWithHyphen);
  }


  // Try each name variation across all campuses
  for (const nameToSearch of namesToTry) {
    
    for (const campus of ASU_CAMPUSES) {
      try {
        const rmp_instance = new RateMyProfessor(campus, nameToSearch);
        const result: ProfessorData = await rmp_instance.get_professor_info();
        
        if (validateProfessor(professorName, result, nameToSearch)) {
          const topTags = await getTopTags(nameToSearch, campus);
          if (topTags) {
            result.topTags = topTags;
          }
          return result;
        } else {
          continue;
        }
      } catch (error) {
        const errorMsg = `${campus} (${nameToSearch}): ${error instanceof Error ? error.message : 'Unknown error'}`;
        errors.push(errorMsg);
        continue; 
      }
    }
  }
  
  // If we get here, no campus had a valid match for any name variation
  throw new Error(`Professor "${professorName}" not found at any ASU campus with any name variation. Tried: ${errors.join(', ')}`);
}

function validateProfessor(originalName: string, professorData: ProfessorData | null | undefined, searchedName?: string): boolean {
  if (!professorData || !professorData.firstName || !professorData.lastName) {
    return false;
  }

  const fetchedFullName = `${professorData.firstName} ${professorData.lastName}`
    .trim()
    .replace(/\s+/g, ' ');
  
  const nameToValidate = (searchedName || originalName)
    .trim()
    .replace(/\s+/g, ' '); 


  if (nameToValidate !== fetchedFullName) {
    return false;
  } else {
    return true;
  }
}

async function getRateMyProfessorData(professorName: string) {
  const cacheKey = professorName.toLowerCase().trim();
  try {
    const cachedData = await getWithExpiration(cacheKey);
    if (cachedData !== null) {
      return cachedData;
    }
  } catch (storageError) {
    console.warn(`Cache read failed for "${professorName}":`, storageError);
  }

  try {
    const result = await searchAsuCampuses(professorName);
    try {
      await setWithExpiration(cacheKey, result, CACHE_DURATION);
    }
    catch (storageError) {
      console.warn(`Cache write failed for "${professorName}":`, storageError);
    }

    return result;

  } catch (error) {
    console.warn(`IMPORTANT: Could not find professor "${professorName}":`, error instanceof Error ? error.message : error);

    const failureResult = {
      error: true,
      message: `Professor "${professorName}" not found`,
      searchedName: professorName,
      timestamp: Date.now()
    };

    return failureResult;
  }
}

async function clearProfessorCache() {
  await storage.clear();
}

chrome.runtime.onMessage.addListener(
  function (request, _sender, sendResponse) {
    if (request.professorName) {
      (async () => {
        try {
          const professor_info = await getRateMyProfessorData(request.professorName);
          
          if ('error' in professor_info) {
            sendResponse({ 
              success: false, 
              error: professor_info.message,
              cached: false 
            });
          } else {
            sendResponse({ success: true, data: professor_info });
          }
        } catch (error) {
          console.error("Unexpected error fetching professor info:", error);
          sendResponse({ 
            success: false, 
            error: "An unexpected error occurred",
            details: (error as Error).message 
          });
        }
      })();

      return true; // Keep the message channel open for async response
    }
    else if (request.type === CACHE_CLEAR_MESSAGE) {
      (async () => {
        try {
          await clearProfessorCache();
          sendResponse({ success: true });
        }
        catch (error) {
          console.error("Error clearing professor cache:", error);
          sendResponse({ success: false, error: error instanceof Error ? error.message : "Unknown error"});
        }
      })();

      return true;
    }
  }
);

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === CLEANUP_ALARM_NAME) {
    try {
      await cleanupExpiredEntries();
    } catch (error) {
      console.error("Alarm cleanup failed:", error);
    }
  }
});
