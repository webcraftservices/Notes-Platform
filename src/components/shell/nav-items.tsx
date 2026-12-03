import { Home, BookOpen, Users, FolderOpen, Sparkles, Search, Layers, HelpCircle } from "lucide-react";

export const NAV_ITEMS = [
  { href: "/home", label: "Home", icon: Home },
  { href: "/subjects", label: "My Subjects", icon: BookOpen },
  { href: "/flashcards", label: "Flashcards", icon: Layers },
  { href: "/quizzes", label: "Quizzes", icon: HelpCircle },
  { href: "/groups", label: "Groups", icon: Users },
  { href: "/materials", label: "Materials", icon: FolderOpen },
  { href: "/assistant", label: "AI Assistant", icon: Sparkles },
  { href: "/search", label: "Search", icon: Search },
];
